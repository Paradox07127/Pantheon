import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OpencodeAdapter, readProcessIdentity } from '@pantheon/adapters';
import {
  NATIVE_ENV_ALLOWLIST,
  SessionStartError,
  type AgentEvent,
  type SessionHandle,
  type SessionSpec,
} from '@pantheon/domain';

const server = fileURLToPath(new URL('./fake-opencode-server.mjs', import.meta.url));
const roots: string[] = [];
const open: { adapter: OpencodeAdapter; handle: SessionHandle }[] = [];

interface Entry {
  kind: 'launch' | 'request';
  argv?: string[];
  cwd?: string;
  port?: number;
  helper?: number;
  config?: string;
  method?: string;
  path?: string;
  body?: Record<string, unknown>;
  authorized?: boolean;
}

interface Rule {
  action: string;
  resource: string;
  effect: 'allow' | 'deny' | 'ask';
}

/** What OpenCode does with an action under the rules: the last matching rule wins. */
const effect = (rules: unknown, action: string) =>
  (rules as Rule[] | undefined)?.findLast(
    (rule) =>
      rule.action === action ||
      (rule.action.endsWith('*') && action.startsWith(rule.action.slice(0, -1))),
  )?.effect;

/** An `opencode` executable that runs the fake server, with the given version. */
function setup(options: { version?: string; env?: Record<string, string> } = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pantheon-opencode-')));
  roots.push(root);
  const log = path.join(root, 'requests.jsonl');
  const binary = path.join(root, 'opencode');
  writeFileSync(
    binary,
    `#!/bin/sh\n${options.version ? `FAKE_OPENCODE_VERSION='${options.version}' ` : ''}exec '${process.execPath}' '${server}' "$@"\n`,
  );
  chmodSync(binary, 0o755);
  const spec: SessionSpec = {
    platform_session_id: 'opencode-session',
    project_id: 'opencode-project',
    runtime: 'opencode',
    device_id: 'local',
    role: 'writer',
    cwd: root,
    env_allowlist: NATIVE_ENV_ALLOWLIST,
    env: { FAKE_OPENCODE_LOG: log, ...options.env },
    skills: [],
    mcp_servers: [],
    pantheon_mcp: { command: '/bin/pantheon-mcp', args: ['--stdio'], env: { TOKEN: 'secret' } },
    budget: { max_turns: 1, wall_time_ms: 60000 },
  };
  const adapter = new OpencodeAdapter(binary, options.version ?? '2.3.2');
  const events: AgentEvent[] = [];
  const entries = (): Entry[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Entry)
      : [];
  const requests = (method: string, suffix: string) =>
    entries().filter(
      (entry) =>
        entry.kind === 'request' && entry.method === method && entry.path!.endsWith(suffix),
    );
  const start = async (resumeId?: string, overrides: Partial<SessionSpec> = {}) => {
    const handle =
      resumeId === undefined
        ? await adapter.start({ ...spec, ...overrides }, (event) => events.push(event))
        : await adapter.resume({ ...spec, ...overrides }, resumeId, (event) => events.push(event));
    open.push({ adapter, handle });
    return handle;
  };
  const ofKind = <K extends AgentEvent['kind']>(kind: K) =>
    events.filter((event): event is Extract<AgentEvent, { kind: K }> => event.kind === kind);
  const text = () =>
    ofKind('message.delta')
      .map((event) => event.text)
      .join('');
  const completed = async (turn_id: string) => {
    await vi.waitFor(() =>
      expect(ofKind('turn.completed').some((event) => event.turn_id === turn_id)).toBe(true),
    );
    return ofKind('turn.completed').filter((event) => event.turn_id === turn_id);
  };
  return { adapter, spec, events, entries, requests, start, ofKind, text, completed };
}

afterEach(async () => {
  for (const { adapter, handle } of open.splice(0)) await adapter.close(handle, Date.now() + 5000);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('OpenCode adapter', () => {
  it('starts one authenticated loopback server per session in its working folder', async () => {
    const oc = setup();
    const handle = await oc.start();
    const launch = oc.entries().find((entry) => entry.kind === 'launch')!;
    expect(launch.argv).toEqual(['serve', '--hostname', '127.0.0.1', '--port', '0']);
    expect(launch.cwd).toBe(oc.spec.cwd);
    expect(JSON.parse(launch.config!)).toEqual({
      mcp: {
        servers: {
          pantheon: {
            type: 'local',
            command: ['/bin/pantheon-mcp', '--stdio'],
            environment: { TOKEN: 'secret' },
          },
        },
      },
    });
    const created = oc.requests('POST', '/api/session')[0]!;
    expect(created.authorized).toBe(true);
    expect(created.body).toMatchObject({ location: { directory: oc.spec.cwd } });
    expect(handle.native_session_id).toMatch(/^ses_/);
    expect(oc.ofKind('session.started')).toEqual([
      expect.objectContaining({
        native_session_id: handle.native_session_id,
        reported_model: 'fake/fake-model',
      }),
    ]);
    const anonymous = await fetch(`http://127.0.0.1:${launch.port}/api/session`);
    expect(anonymous.status).toBe(401);
  });

  it('streams reasoning, text and usage and ends the turn once', async () => {
    const oc = setup();
    const handle = await oc.start();
    expect(await oc.adapter.send(handle, { turn_id: 'hello-turn', input: 'say hello' })).toEqual({
      turn_id: 'hello-turn',
      status: 'delivered',
    });
    expect(await oc.completed('hello-turn')).toEqual([
      expect.objectContaining({ status: 'completed' }),
    ]);
    expect(oc.ofKind('reasoning').map((event) => event.text)).toEqual(['Thinking']);
    expect(oc.ofKind('message.delta').map((event) => event.text)).toEqual(['Hel', 'lo']);
    expect(oc.ofKind('usage.updated')).toEqual([
      expect.objectContaining({
        turn_id: 'hello-turn',
        input_tokens: 14,
        cached_input_tokens: 3,
        cache_write_input_tokens: 1,
        output_tokens: 7,
        reasoning_output_tokens: 2,
        cost_usd: 0.01,
        cost_source: 'provider_reported',
      }),
    ]);
    expect(oc.requests('POST', '/prompt')[0]!.body).toEqual({ text: 'say hello' });
    expect(oc.events.at(-1)).toMatchObject({ kind: 'turn.completed', turn_id: 'hello-turn' });
  });

  it.each(['allow', 'allow_session'] as const)(
    'answers a permission request %s with a one-time grant',
    async (decision) => {
      const oc = setup();
      const handle = await oc.start();
      await oc.adapter.send(handle, { turn_id: 'ask-turn', input: 'permission please' });
      await vi.waitFor(() => expect(oc.ofKind('permission.requested')).toHaveLength(1));
      const request = oc.ofKind('permission.requested')[0]!;
      expect(request).toMatchObject({
        turn_id: 'ask-turn',
        tool: 'bash',
        detail: { tool_call_id: 'call_bash', input: { resources: ['ls -la'] } },
      });
      expect(await oc.adapter.answerPermission(handle, request.request_id, decision)).toEqual({
        ok: true,
      });
      expect(await oc.completed('ask-turn')).toEqual([
        expect.objectContaining({ status: 'completed' }),
      ]);
      expect(oc.requests('POST', '/reply')[0]!.body).toEqual({ decision: 'once' });
      expect(oc.ofKind('permission.resolved')).toEqual([
        expect.objectContaining({ request_id: request.request_id, decision }),
      ]);
      expect(oc.text()).toBe('once');
    },
  );

  it('creates the session with rules that ask before edits and commands and allow reads', async () => {
    const oc = setup();
    const handle = await oc.start();
    const rules = oc.requests('POST', '/api/session')[0]!.body!.permissions;
    for (const action of ['edit', 'bash', 'webfetch', 'websearch', 'external_directory'])
      expect([action, effect(rules, action)]).toEqual([action, 'ask']);
    for (const action of ['read', 'glob', 'grep', 'question', 'task', 'pantheon_update_board'])
      expect([action, effect(rules, action)]).toEqual([action, 'allow']);
    await oc.adapter.send(handle, { turn_id: 'edit-turn', input: 'permission edit' });
    await vi.waitFor(() => expect(oc.ofKind('permission.requested')).toHaveLength(1));
    expect(oc.ofKind('permission.requested')[0]).toMatchObject({
      tool: 'edit',
      rule: 'edit(probe.txt)',
      detail: { input: { resources: ['probe.txt'] } },
    });
  });

  it('resumes a saved session id on a new server', async () => {
    const oc = setup();
    const handle = await oc.start('ses_saved_1');
    expect(handle.native_session_id).toBe('ses_saved_1');
    expect(oc.requests('GET', '/api/session/ses_saved_1')).toHaveLength(1);
    expect(oc.requests('POST', '/api/session')).toHaveLength(0);
    await oc.adapter.send(handle, { turn_id: 'resumed-turn', input: 'say hello' });
    expect(await oc.completed('resumed-turn')).toEqual([
      expect.objectContaining({ status: 'completed' }),
    ]);
    expect(oc.requests('POST', '/api/session/ses_saved_1/prompt')).toHaveLength(1);
    const missing = await oc.start('ses_missing').catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(SessionStartError);
  });

  it('empties the process group of the server on close', async () => {
    const oc = setup();
    const handle = await oc.start();
    const pid = handle.process_identity!.pid;
    const helper = oc.entries().find((entry) => entry.kind === 'launch')!.helper!;
    expect(readProcessIdentity(helper)).toBeDefined();
    open.splice(0);
    const receipt = await oc.adapter.close(handle, Date.now() + 5000);
    expect(receipt.stopped).toBe(true);
    expect(() => process.kill(-pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    expect(readProcessIdentity(helper)).toBeUndefined();
    expect((await oc.adapter.inspect(handle)).state).toBe('exited');
  });
});
