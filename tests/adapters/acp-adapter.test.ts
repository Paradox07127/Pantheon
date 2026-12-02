import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpAdapter, acpProfiles, readProcessIdentity } from '@pantheon/adapters';
import {
  NATIVE_ENV_ALLOWLIST,
  SessionStartError,
  type AgentEvent,
  type SessionHandle,
  type SessionSpec,
} from '@pantheon/domain';

const server = fileURLToPath(new URL('./fake-acp-server.mjs', import.meta.url));
const roots: string[] = [];
const open: { adapter: AcpAdapter; handle: SessionHandle }[] = [];

type Frame = {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: { outcome?: { outcome: string; optionId?: string } };
};

function setup(env: Record<string, string> = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-acp-'));
  roots.push(root);
  const log = path.join(root, 'frames.jsonl');
  const spec: SessionSpec = {
    platform_session_id: 'acp-session',
    project_id: 'acp-project',
    runtime: 'scripted-acp',
    device_id: 'local',
    role: 'writer',
    cwd: root,
    env_allowlist: NATIVE_ENV_ALLOWLIST,
    env: { FAKE_ACP_LOG: log, ...env },
    skills: [],
    mcp_servers: [],
    budget: { max_turns: 1, wall_time_ms: 60000 },
  };
  const adapter = new AcpAdapter({
    name: 'scripted-acp',
    binary: process.execPath,
    args: [server],
    profile: { binary: process.execPath, args: [] },
  });
  const events: AgentEvent[] = [];
  const frames = (): Frame[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Frame)
      : [];
  const start = async (resumeId?: string) => {
    const handle =
      resumeId === undefined
        ? await adapter.start(spec, (event) => events.push(event))
        : await adapter.resume(spec, resumeId, (event) => events.push(event));
    open.push({ adapter, handle });
    return handle;
  };
  const completions = () => events.filter((event) => event.kind === 'turn.completed');
  const ofTurn = (turn_id: string) => events.filter((event) => event.turn_id === turn_id);
  return { adapter, spec, events, frames, start, completions, ofTurn };
}

afterEach(async () => {
  for (const { adapter, handle } of open.splice(0)) await adapter.close(handle, Date.now() + 5000);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('ACP adapter', () => {
  it('handshakes with protocol version 1 over JSON-RPC 2.0 and reports the session', async () => {
    const acp = setup();
    const handle = await acp.start();
    const [initialize, created] = acp.frames();
    expect(initialize).toMatchObject({
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {} },
        },
      },
    });
    expect(created).toMatchObject({
      jsonrpc: '2.0',
      method: 'session/new',
      params: { cwd: acp.spec.cwd, mcpServers: [] },
    });
    expect(acp.events).toEqual([
      expect.objectContaining({
        kind: 'session.started',
        native_session_id: 'fake-session-1',
        reported_model: 'Fake model',
      }),
    ]);
    expect(handle.native_session_id).toBe('fake-session-1');
  });

  it('streams a text turn and ends it with one completion', async () => {
    const acp = setup();
    const handle = await acp.start();
    expect(await acp.adapter.send(handle, { turn_id: 'text-turn', input: 'text' })).toEqual({
      turn_id: 'text-turn',
      status: 'delivered',
    });
    await vi.waitFor(() => expect(acp.completions()).toHaveLength(1));
    const turn = acp.ofTurn('text-turn');
    expect(turn[0]).toMatchObject({ kind: 'turn.started' });
    expect(
      turn.filter((event) => event.kind === 'message.delta').map((event) => event.text),
    ).toEqual(['Hel', 'lo', ' world']);
    expect(turn.filter((event) => event.kind === 'usage.updated')).toEqual([
      expect.objectContaining({
        context_tokens: 1200,
        context_window: 200000,
        cost_usd: 0.25,
        cost_source: 'provider_reported',
      }),
      expect.objectContaining({ context_tokens: 1300, cost_source: 'unknown' }),
    ]);
    expect(turn.filter((event) => event.kind === 'usage.updated')[1]).not.toHaveProperty(
      'cost_usd',
    );
    expect(turn).toContainEqual(
      expect.objectContaining({ kind: 'title.generated', title: 'Greeting' }),
    );
    expect(turn).toContainEqual(
      expect.objectContaining({ kind: 'native', native_type: 'available_commands_update' }),
    );
    expect(turn.at(-1)).toMatchObject({ kind: 'turn.completed', status: 'completed' });
    expect(acp.events.map((event) => event.provider_sequence)).toEqual(
      acp.events.map((_, index) => index + 1),
    );
    expect((await acp.adapter.inspect(handle)).state).toBe('idle');
  });

  it('reports tool calls that succeed and fail', async () => {
    const acp = setup();
    const handle = await acp.start();
    await acp.adapter.send(handle, { turn_id: 'tool-turn', input: 'tools' });
    await vi.waitFor(() => expect(acp.completions()).toHaveLength(1));
    const tools = acp
      .ofTurn('tool-turn')
      .filter((event) => event.kind === 'tool.started' || event.kind === 'tool.completed');
    expect(tools).toEqual([
      expect.objectContaining({
        kind: 'tool.started',
        tool_call_id: 'call-read',
        name: 'Read notes.md',
        input: { path: 'notes.md' },
      }),
      expect.objectContaining({
        kind: 'tool.completed',
        tool_call_id: 'call-read',
        ok: true,
        output: { content: 'notes' },
      }),
      expect.objectContaining({
        kind: 'tool.started',
        tool_call_id: 'call-run',
        name: 'Run tests',
      }),
      expect.objectContaining({ kind: 'tool.completed', tool_call_id: 'call-run', ok: false }),
    ]);
    expect(acp.ofTurn('tool-turn')).toContainEqual(
      expect.objectContaining({ kind: 'native', native_type: 'tool_call_update' }),
    );
  });

  it('rejects write requests of a read-only turn without asking', async () => {
    const acp = setup();
    const handle = await acp.start();
    await acp.adapter.send(handle, {
      turn_id: 'read-only-turn',
      input: 'permission',
      read_only: true,
    });
    await vi.waitFor(() => expect(acp.completions()).toHaveLength(1));
    expect(acp.events.filter((event) => event.kind.startsWith('permission.'))).toEqual([]);
    expect(acp.frames().find((frame) => frame.result?.outcome)?.result).toEqual({
      outcome: { outcome: 'selected', optionId: 'opt-reject-once' },
    });
    await acp.adapter.send(handle, { turn_id: 'flipped-turn', input: 'permission' });
    acp.adapter.setTurnReadOnly!(handle, true);
    await vi.waitFor(() => expect(acp.completions()).toHaveLength(2));
    expect(acp.events.filter((event) => event.kind.startsWith('permission.'))).toEqual([]);
  });

  it('interrupts a turn and withdraws its pending permission request', async () => {
    const acp = setup();
    const handle = await acp.start();
    await acp.adapter.send(handle, { turn_id: 'interrupted-turn', input: 'permission' });
    await vi.waitFor(() =>
      expect(acp.events).toContainEqual(expect.objectContaining({ kind: 'permission.requested' })),
    );
    expect(await acp.adapter.interrupt!(handle)).toEqual({ ok: true });
    await vi.waitFor(() => expect(acp.completions()).toHaveLength(1));
    expect(acp.completions()[0]).toMatchObject({
      turn_id: 'interrupted-turn',
      status: 'interrupted',
    });
    expect(acp.frames().find((frame) => frame.result?.outcome)?.result).toEqual({
      outcome: { outcome: 'cancelled' },
    });
    expect(acp.frames()).toContainEqual(
      expect.objectContaining({
        method: 'session/cancel',
        params: { sessionId: 'fake-session-1' },
      }),
    );
    expect(acp.events).toContainEqual(
      expect.objectContaining({ kind: 'permission.resolved', decision: 'deny', cancelled: true }),
    );
    await acp.adapter.send(handle, { turn_id: 'held-turn', input: 'hold' });
    expect(await acp.adapter.interrupt!(handle)).toEqual({ ok: true });
    await vi.waitFor(() => expect(acp.completions()).toHaveLength(2));
    expect(acp.completions()[1]).toMatchObject({ turn_id: 'held-turn', status: 'interrupted' });
  });

  it('fails the turn once and reports the exit when the agent dies mid-turn', async () => {
    const acp = setup();
    const handle = await acp.start();
    await acp.adapter.send(handle, { turn_id: 'dying-turn', input: 'exit' });
    await vi.waitFor(() =>
      expect(acp.events).toContainEqual(expect.objectContaining({ kind: 'session.exited' })),
    );
    expect(acp.completions()).toEqual([
      expect.objectContaining({ turn_id: 'dying-turn', status: 'failed' }),
    ]);
    expect(acp.events.at(-1)).toMatchObject({ kind: 'session.exited', code: 3 });
    expect(acp.events).toContainEqual(
      expect.objectContaining({
        kind: 'runtime.disconnected',
        reason: expect.stringContaining('scripted-acp'),
      }),
    );
    expect(acp.completions()[0]).toMatchObject({ error: expect.stringContaining('scripted-acp') });
    const completed = acp.events.indexOf(acp.completions()[0]!);
    expect(
      acp.events.slice(completed + 1).filter((event) => event.turn_id === 'dying-turn'),
    ).toEqual([]);
    expect((await acp.adapter.inspect(handle)).state).toBe('exited');
  });

  it('resumes with session/resume and rejects a session the agent cannot find', async () => {
    const acp = setup({ FAKE_ACP_RESUME_METHOD: 'resume' });
    const handle = await acp.start('earlier-session');
    expect(acp.frames()[1]).toMatchObject({
      method: 'session/resume',
      params: { sessionId: 'earlier-session', cwd: acp.spec.cwd, mcpServers: [] },
    });
    expect(acp.frames().map((frame) => frame.method)).not.toContain('session/load');
    expect(handle.native_session_id).toBe('earlier-session');
    expect(acp.events[0]).toMatchObject({
      kind: 'session.started',
      native_session_id: 'earlier-session',
    });
    const missing = setup();
    const failure = await missing.start('missing-session').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SessionStartError);
    expect((failure as SessionStartError).message).toMatch(/missing-session/);
    expect((failure as SessionStartError).stop.stopped).toBe(true);
  });

  it('sets the model and effort through the session config options', async () => {
    const acp = setup();
    const handle = await acp.start();
    expect(await acp.adapter.setModel!(handle, 'other-model', 'high')).toEqual({ ok: true });
    expect(acp.frames().filter((frame) => frame.method === 'session/set_config_option')).toEqual([
      expect.objectContaining({
        params: { sessionId: 'fake-session-1', configId: 'model', value: 'other-model' },
      }),
      expect.objectContaining({
        params: { sessionId: 'fake-session-1', configId: 'reasoning_effort', value: 'high' },
      }),
    ]);
    expect(handle).toMatchObject({
      requested_model: 'other-model',
      requested_effort: 'high',
      reported_model: 'Other model',
    });
  });

  it('lists the models and thought levels of a probe session started with the listing arguments, naming a shared name by its group, then closes it', async () => {
    const acp = setup();
    // The probe passes the agent no session env, so node reads it from a file.
    const env = path.join(acp.spec.cwd, 'agent.env');
    const log = path.join(acp.spec.cwd, 'frames.jsonl');
    const argv = path.join(acp.spec.cwd, 'argv.json');
    writeFileSync(
      env,
      `FAKE_ACP_LOG=${log}\nFAKE_ACP_GROUPED_MODELS=1\nFAKE_ACP_ARGV_LOG=${argv}\n`,
    );
    const adapter = new AcpAdapter({
      name: 'scripted-acp',
      binary: process.execPath,
      args: [`--env-file=${env}`, server],
      profile: {
        binary: process.execPath,
        args: [],
        listArgs: ['--keep-no-record'],
      },
    });
    const shared = {
      permission_modes: [],
      efforts: ['none', 'low', 'high', 'max'],
      default_effort: 'high',
    };
    expect(await adapter.models(acp.spec.cwd)).toEqual([
      {
        id: '["fake-provider","fake-flash"]',
        label: 'fake-flash',
        resolved: 'fake-flash',
        default: true,
        ...shared,
      },
      {
        id: '["fake-provider","fake-pro"]',
        label: 'Fake-Pro (Fake provider)',
        description: 'Stronger reasoning',
        resolved: 'Fake-Pro (Fake provider)',
        default: false,
        ...shared,
      },
      {
        id: '["fake-account","fake-pro"]',
        label: 'Fake-Pro (Fake account)',
        resolved: 'Fake-Pro (Fake account)',
        default: false,
        ...shared,
      },
    ]);
    expect(JSON.parse(readFileSync(argv, 'utf8'))).toEqual(['--keep-no-record']);
    expect(acp.frames().map((frame) => [frame.method, frame.params])).toEqual([
      [
        'initialize',
        expect.objectContaining({
          protocolVersion: 1,
          clientInfo: {
            name: 'pantheon',
            title: 'Pantheon',
            version: JSON.parse(
              readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
            ).version,
          },
        }),
      ],
      ['session/new', { cwd: acp.spec.cwd, mcpServers: [] }],
      ['session/close', { sessionId: 'fake-session-1' }],
    ]);
  });

  it('passes the Pantheon MCP server to the agent as a stdio server', async () => {
    const acp = setup();
    acp.spec.pantheon_mcp = {
      command: '/usr/bin/pantheon-mcp',
      args: ['--session', 'acp-session'],
      env: { PANTHEON_TOKEN: 'secret', PANTHEON_URL: 'http://127.0.0.1:1' },
    };
    await acp.start();
    expect(acp.frames()[1]).toMatchObject({
      method: 'session/new',
      params: {
        mcpServers: [
          {
            name: 'pantheon',
            command: '/usr/bin/pantheon-mcp',
            args: ['--session', 'acp-session'],
            env: [
              { name: 'PANTHEON_TOKEN', value: 'secret' },
              { name: 'PANTHEON_URL', value: 'http://127.0.0.1:1' },
            ],
          },
        ],
      },
    });
    const resumed = setup();
    resumed.spec.pantheon_mcp = acp.spec.pantheon_mcp;
    await resumed.start('earlier-session');
    expect(resumed.frames()[1]).toMatchObject({
      method: 'session/resume',
      params: { mcpServers: [expect.objectContaining({ name: 'pantheon' })] },
    });
  });

  it('stops the agent process on close', async () => {
    const acp = setup();
    const handle = await acp.start();
    const pid = handle.process_identity!.pid;
    expect(readProcessIdentity(pid)).toBeDefined();
    open.splice(0);
    const receipt = await acp.adapter.close(handle, Date.now() + 5000);
    expect(receipt.stopped).toBe(true);
    expect(readProcessIdentity(pid)).toBeUndefined();
    expect((await acp.adapter.inspect(handle)).state).toBe('exited');
  });
});

describe('agy user extensions', () => {
  function agy() {
    const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-agy-'));
    roots.push(root);
    const home = path.join(root, 'home');
    mkdirSync(home);
    const adapter = new AcpAdapter({ name: 'agy', profile: acpProfiles.agy!, home });
    return { home, adapter };
  }

  it('lists the user-level agy MCP servers and skills from the files without starting agy', async () => {
    const { home, adapter } = agy();
    const config = path.join(home, '.gemini', 'config');
    mkdirSync(path.join(config, 'skills', 'x'), { recursive: true });
    mkdirSync(path.join(home, '.agents', 'skills', 'y'), { recursive: true });
    writeFileSync(
      path.join(config, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { a: { command: 'a' }, b: { command: 'b' } } }),
    );
    expect(await adapter.inventory!(home)).toEqual({
      runtime: 'agy',
      mcp_servers: [
        { name: 'a', enabled: true, user: true },
        { name: 'b', enabled: true, user: true },
      ],
      plugins: [],
      skills: [
        { id: 'x', name: 'x', enabled: true, user: true },
        { id: 'y', name: 'y', enabled: true, user: true },
      ],
      apps: false,
      connectors: [],
      hooks: [],
    });
  });
});

describe('grok user extensions', () => {
  it('lists the MCP servers, skills and plugins grok inspect reports, marking the user-level ones', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-grok-'));
    roots.push(root);
    const home = path.join(root, 'home');
    const cwd = path.join(root, 'project');
    mkdirSync(cwd);
    const source = (type: string, file: string) => ({ type, path: file });
    // Fields as grok 1.0.77 prints them from `grok inspect --json`.
    const sample = {
      projectRoot: null,
      projectTrusted: false,
      mcpServers: [
        {
          name: 'claude-user',
          transport: 'stdio',
          target: 'a',
          source: source('claudeJson', path.join(home, '.claude.json')),
          compatibilityStatus: 'enabled',
          vendor: 'claude',
        },
        {
          name: 'grok-user',
          transport: 'stdio',
          target: 'b',
          source: source('config', path.join(home, '.grok', 'config.toml')),
        },
        {
          name: 'project-server',
          transport: 'stdio',
          target: 'c',
          source: source('mcpJson', path.join(cwd, '.mcp.json')),
          disabledReason: 'not in allowedMcpServers (managed_config.toml)',
        },
      ],
      skills: [
        {
          name: 'from-grok',
          description: 'd',
          source: source('user', path.join(home, '.grok', 'skills', 'from-grok', 'SKILL.md')),
          userInvocable: true,
        },
        {
          name: 'from-claude',
          description: 'd',
          source: source('user', path.join(home, '.claude', 'skills', 'claude-dir', 'SKILL.md')),
          userInvocable: true,
          vendor: 'claude',
          disabled: true,
          compatibilityStatus: 'disabled',
        },
        {
          name: 'from-agents',
          description: 'd',
          source: source('user', path.join(home, '.agents', 'skills', 'from-agents', 'SKILL.md')),
          userInvocable: true,
        },
      ],
      plugins: [
        {
          name: 'tools',
          scope: 'user',
          path: '/plugins/tools',
          enabled: true,
          provides: { skills: 1, agents: 0, hooks: true, mcpServers: 0 },
        },
      ],
      hooks: [],
    };
    const output = path.join(root, 'inspect.json');
    writeFileSync(output, JSON.stringify(sample));
    const called = path.join(root, 'called.txt');
    const binary = path.join(root, 'grok');
    writeFileSync(
      binary,
      `#!/bin/sh\nprintf '%s|%s' "$*" "$(pwd -P)" > '${called}'\ncat '${output}'\n`,
      { mode: 0o755 },
    );
    const adapter = new AcpAdapter({ name: 'grok', profile: acpProfiles.grok!, binary, home });
    expect(await adapter.inventory!(cwd)).toEqual({
      runtime: 'grok',
      mcp_servers: [
        { name: 'claude-user', enabled: true, user: true },
        { name: 'grok-user', enabled: true, user: true },
        { name: 'project-server', enabled: false },
      ],
      plugins: [{ id: 'tools', enabled: true }],
      skills: [
        { id: 'from-grok', name: 'from-grok', enabled: true, user: true },
        { id: 'claude-dir', name: 'from-claude', enabled: false, user: true },
        { id: 'from-agents', name: 'from-agents', enabled: true, user: true },
      ],
      apps: false,
      connectors: [],
      hooks: [],
    });
    expect(readFileSync(called, 'utf8')).toBe(`inspect --json|${realpathSync(cwd)}`);
  });
});
