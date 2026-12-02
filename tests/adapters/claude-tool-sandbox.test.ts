import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  Options,
  SDKMessage,
} from '../../packages/adapters/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts';
import { ClaudeAdapter, buildClaudeOptions } from '../../packages/adapters/src/claude.js';
import { plannerInstructions } from '../../packages/adapters/src/planner.js';
import { NATIVE_ENV_ALLOWLIST, type AgentEvent, type SessionSpec } from '@pantheon/domain';

const roots: string[] = [];
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** How the CLI reports the server passed to the SDK in mcpServers. */
const pantheonServer = { name: 'pantheon', source: 'dynamic' };

function writerSpec(): SessionSpec {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pantheon-tools-')));
  roots.push(root);
  for (const name of ['work', 'private', 'source', 'outside']) mkdirSync(path.join(root, name));
  mkdirSync(path.join(root, 'work/.git'));
  writeFileSync(path.join(root, 'work/.git/config'), '');
  symlinkSync(path.join(root, 'private'), path.join(root, 'work/private-link'));
  symlinkSync(path.join(root, 'outside'), path.join(root, 'work/outside-link'));
  symlinkSync(path.join(root, 'private/missing'), path.join(root, 'work/dangling-link'));
  const cwd = path.join(root, 'work');
  return {
    platform_session_id: 'sandbox-session',
    project_id: 'sandbox-project',
    runtime: 'claude',
    device_id: 'local',
    role: 'writer',
    cwd,
    env_allowlist: NATIVE_ENV_ALLOWLIST,
    skills: [],
    mcp_servers: [],
    extensions: { mode: 'none' },
    sandbox: {
      writable_roots: [cwd],
      protected_entries: [
        { path: path.join(root, 'private'), deny: 'read_write' },
        { path: path.join(root, 'source'), deny: 'write' },
        { path: path.join(cwd, '.git/config'), deny: 'write' },
      ],
    },
    budget: { max_turns: 1, wall_time_ms: 10000 },
  };
}

async function running(spec = writerSpec(), method: 'start' | 'resume' = 'start') {
  const ended = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<void>();
  const events: AgentEvent[] = [];
  let options!: Options;
  const stream = {
    initializationResult: async () => ({
      account: { apiProvider: 'firstParty', subscriptionType: 'max' },
    }),
    setPermissionMode: vi.fn(async () => {}),
    close: vi.fn(() => ended.resolve()),
    async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
      await ended.promise;
    },
  };
  const query = vi.fn((args: { options?: Options }) => {
    options = args.options!;
    return stream;
  });
  const adapter = new ClaudeAdapter('fake-claude', 'test', query as never);
  const sink = (event: AgentEvent) => {
    events.push(event);
    if (event.kind === 'turn.completed') completed.resolve();
  };
  const handle =
    method === 'start'
      ? await adapter.start(spec, sink)
      : await adapter.resume(spec, 'native-writer', sink);
  cleanup.push(() => adapter.close(handle, Date.now() + 1000));
  await adapter.send(handle, { turn_id: 'sandbox-turn', input: 'edit a file' });
  let calls = 0;
  const tool = (
    name: string,
    input: Record<string, unknown>,
    signal = new AbortController().signal,
  ) =>
    options.canUseTool!(name, input, {
      signal,
      toolUseID: `tool-${++calls}`,
      requestId: `request-${calls}`,
    });
  return {
    adapter,
    handle,
    events,
    options,
    spec,
    stream,
    tool,
    end: ended.resolve,
    completed: completed.promise,
  };
}

it('allows reviewer reads while denying file writes and shell writes to home, the worktree and the project', async () => {
  const spec = writerSpec();
  spec.role = 'reviewer';
  spec.sandbox!.writable_roots = [];
  spec.sandbox!.protected_entries.push({ path: spec.cwd, deny: 'write' });
  const f = await running(spec);
  expect(f.options.tools).toEqual({ type: 'preset', preset: 'claude_code' });
  expect(f.options.systemPrompt).toBeUndefined();
  expect(f.options.settingSources).toEqual([]);
  expect(f.options.strictMcpConfig).toBe(true);
  for (const [tool, input] of [
    ['Read', { file_path: 'artifact' }],
    ['Grep', { pattern: 'finding' }],
    ['Glob', { pattern: '**/*' }],
    ['Bash', { command: 'cat artifact' }],
  ] as const)
    expect(await f.tool(tool, input)).toMatchObject({ behavior: 'allow' });
  for (const file_path of ['artifact', path.join(spec.cwd, '../outside/new')]) {
    for (const tool of ['Write', 'Edit', 'MultiEdit'])
      expect(await f.tool(tool, { file_path })).toMatchObject({ behavior: 'deny' });
    expect(await f.tool('NotebookEdit', { notebook_path: file_path })).toMatchObject({
      behavior: 'deny',
    });
  }
  const hidden = spec.sandbox!.protected_entries.filter((entry) => entry.deny === 'read_write');
  for (const entry of hidden) {
    expect(await f.tool('Read', { file_path: path.join(entry.path, 'secret') })).toMatchObject({
      behavior: 'deny',
    });
    for (const tool of ['Grep', 'Glob'])
      expect(await f.tool(tool, { path: entry.path, pattern: '*' })).toMatchObject({
        behavior: 'deny',
      });
  }
  expect(f.options.settings).toMatchObject({
    permissions: {
      deny: expect.arrayContaining(
        hidden.flatMap((entry) => [`Read(/${entry.path})`, `Read(/${entry.path}/**)`]),
      ),
    },
  });
  expect(f.options.sandbox).toMatchObject({
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    filesystem: {
      allowWrite: [],
      denyRead: hidden.map((entry) => entry.path),
      denyWrite: expect.arrayContaining([os.homedir(), spec.cwd]),
    },
  });
  expect(
    await f.tool('Bash', { command: 'echo bypass', dangerouslyDisableSandbox: true }),
  ).toMatchObject({ behavior: 'deny' });
  expect(f.events.filter((event) => event.kind === 'permission.requested')).toEqual([]);
});

it('denies a task writer reading other worktrees, native session records and reviews', async () => {
  const spec = writerSpec();
  const root = path.dirname(spec.cwd);
  const hidden = [
    path.join(root, 'other-worktree'),
    path.join(root, 'home/.claude/projects'),
    path.join(root, 'codex/sessions'),
    path.join(root, 'managed/project/reviews'),
  ];
  spec.sandbox!.protected_entries.push(
    { path: path.join(root, 'home/.claude'), deny: 'write' },
    { path: path.join(root, 'codex'), deny: 'write' },
    ...hidden.map((target) => ({ path: target, deny: 'read_write' as const })),
  );
  const f = await running(spec);
  for (const target of hidden)
    expect(await f.tool('Read', { file_path: path.join(target, 'record') })).toMatchObject({
      behavior: 'deny',
    });
  expect(f.options.settings).toMatchObject({
    permissions: {
      deny: expect.arrayContaining(
        hidden.flatMap((target) => [`Read(/${target})`, `Read(/${target}/**)`]),
      ),
    },
  });
  expect(f.options.sandbox).toMatchObject({
    filesystem: { denyRead: expect.arrayContaining(hidden) },
  });
});

it('denies the tools a writer gets without asking once its turn has ended', async () => {
  const f = await running();
  const file_path = path.join(f.spec.cwd, 'notes.txt');
  expect(await f.tool('Write', { file_path })).toMatchObject({ behavior: 'allow' });
  f.end();
  await f.completed;
  expect(await f.tool('Write', { file_path })).toEqual({
    behavior: 'deny',
    message: 'Tool request has no active turn',
  });
  expect(await f.tool('Read', { file_path })).toMatchObject({ behavior: 'deny' });
});

it('gives a planner only protected read tools and its planning instructions', async () => {
  const spec = writerSpec();
  spec.role = 'planner';
  spec.sandbox!.writable_roots = [];
  spec.pantheon_mcp = { command: 'fake-mcp', args: [], env: {} };
  const requestPermission = vi.fn(async () => ({ behavior: 'deny' as const, message: 'Denied' }));
  const options = buildClaudeOptions(
    spec,
    { pathToClaudeCodeExecutable: 'fake-claude' },
    [],
    requestPermission,
  );
  expect.soft(options.tools).toEqual(['Read', 'Glob', 'Grep']);
  expect.soft(options.systemPrompt).toBe(plannerInstructions(spec));
  expect(options.sandbox).toMatchObject({
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    filesystem: {
      allowWrite: [],
      denyRead: [spec.sandbox!.protected_entries[0]!.path],
      denyWrite: [
        os.homedir(),
        spec.cwd,
        ...spec.sandbox!.protected_entries.map((entry) => entry.path),
      ],
    },
  });
  expect(options.settings).toMatchObject({
    permissions: {
      deny: expect.arrayContaining([
        `Read(/${spec.sandbox!.protected_entries[0]!.path})`,
        `Read(/${spec.sandbox!.protected_entries[0]!.path}/**)`,
      ]),
    },
  });
  for (const [tool, input, behavior] of [
    ['Read', { file_path: 'source.ts' }, 'allow'],
    ['Glob', { pattern: '**/*.ts' }, 'allow'],
    ['Grep', { pattern: 'export' }, 'allow'],
    ['mcp__pantheon__project_read', { project_id: spec.project_id }, 'allow'],
    ['Read', { file_path: '../private/secret' }, 'deny'],
    ['Read', { file_path: 'private-link/secret' }, 'deny'],
    ['Glob', { path: '../private', pattern: '*' }, 'deny'],
    ['Grep', { path: '../private', pattern: 'secret' }, 'deny'],
    ['Edit', { file_path: 'source.ts', old_string: '', new_string: 'changed' }, 'deny'],
    ['Write', { file_path: 'source.ts', content: 'changed' }, 'deny'],
    ['Bash', { command: 'cat source.ts' }, 'deny'],
    ['ToolSearch', { query: 'Read' }, 'deny'],
    ['mcp__other__tool', {}, 'deny'],
  ] as const)
    expect
      .soft(
        await options.canUseTool!(tool, input, {
          signal: new AbortController().signal,
          toolUseID: tool,
          requestId: tool,
          ...(tool.startsWith('mcp__pantheon__') ? { mcpServer: pantheonServer } : {}),
        }),
        tool,
      )
      .toMatchObject({ behavior });
  expect.soft(requestPermission).not.toHaveBeenCalled();
});

describe('Claude writer sandbox', () => {
  /** A writer on a device whose worktree, absent on this machine, holds `link -> ../home`. */
  function deviceWriterSpec(plain?: string[]): SessionSpec {
    const local = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pantheon-device-')));
    roots.push(local);
    const device = `/device-root-not-on-this-host-${path.basename(local)}`;
    for (const name of ['work', 'home']) mkdirSync(path.join(local, name));
    symlinkSync('../home', path.join(local, 'work/link'));
    // Plays the device: runs the transport's script against the local copy of its folders.
    const shell = path.join(local, 'device-shell.mjs');
    writeFileSync(
      shell,
      `import { execFileSync } from 'node:child_process';
const [device, local, script] = process.argv.slice(2);
const out = execFileSync('/bin/sh', ['-c', script.replaceAll(device, local)], {
  env: { ...process.env, PATH: \`\${local}/bin:\${process.env.PATH}\` },
});
process.stdout.write(out.toString('latin1').replaceAll(local, device));
`,
    );
    const cwd = `${device}/work`;
    return {
      ...writerSpec(),
      device_id: 'device',
      cwd,
      remote: {
        transport: ['/usr/bin/false'],
        plain_transport: plain ?? [process.execPath, shell, device, local],
        binary: '/device/bin/claude',
      },
      sandbox: { writable_roots: [cwd], protected_entries: [] },
    };
  }
  const toolCall = {
    signal: new AbortController().signal,
    toolUseID: 'tool',
    requestId: 'request',
  };

  it('resolves a device session file target on the device, where a link leaves the writable roots', async () => {
    const spec = deviceWriterSpec();
    const options = buildClaudeOptions(spec, { pathToClaudeCodeExecutable: 'fake-claude' }, []);
    expect(
      await options.canUseTool!(
        'Write',
        { file_path: `${spec.cwd}/link/.bashrc`, content: 'x' },
        toolCall,
      ),
    ).toEqual({ behavior: 'deny', message: 'File writes must stay inside the writable roots' });
    const inside = { file_path: `${spec.cwd}/new/file`, content: 'x' };
    expect(await options.canUseTool!('Write', inside, toolCall)).toEqual({
      behavior: 'allow',
      updatedInput: inside,
    });
    const unreachable = buildClaudeOptions(
      deviceWriterSpec(['/usr/bin/false']),
      { pathToClaudeCodeExecutable: 'fake-claude' },
      [],
    );
    expect(await unreachable.canUseTool!('Write', inside, toolCall)).toEqual({
      behavior: 'deny',
      message: 'Unable to resolve file target on the device',
    });
  });

  it('refuses a device session whose device settings re-allow reading a protected path through a link', async () => {
    const spec: SessionSpec = {
      ...deviceWriterSpec(),
      extensions: {
        mode: 'inherit',
        overrides: {
          disabled_mcp_servers: [],
          disabled_plugins: [],
          disabled_skills: [],
          disable_apps: false,
          disable_hooks: false,
        },
      },
    };
    const [device, local] = spec.remote!.plain_transport!.slice(-2) as [string, string];
    spec.env = { CLAUDE_CONFIG_DIR: `${device}/home/.claude` };
    mkdirSync(path.join(local, 'private'));
    symlinkSync('../private', path.join(local, 'work/alias'));
    mkdirSync(path.join(local, 'work/.claude'));
    const allow = (entry: string) =>
      writeFileSync(
        path.join(local, 'work/.claude/settings.json'),
        JSON.stringify({ sandbox: { filesystem: { allowRead: [entry] } } }),
      );
    spec.sandbox!.protected_entries = [{ path: `${device}/private`, deny: 'read_write' }];
    allow('./notes');
    await running(spec);
    allow('./alias');
    await expect(running(spec)).rejects.toMatchObject({ code: 'protected_read_allowed' });
  });

  it.each([
    ['Bash', { command: 'echo hello > file' }],
    ['Read', { file_path: 'file' }],
    ['Edit', { file_path: 'file', old_string: 'a', new_string: 'b' }],
    ['Write', { file_path: 'new/file', content: 'hello' }],
    ['MultiEdit', { file_path: 'file', edits: [] }],
    ['NotebookEdit', { notebook_path: 'file.ipynb', new_source: 'hello' }],
    ['Glob', { path: '.', pattern: '**/*' }],
    ['Grep', { path: '.', pattern: 'hello' }],
    ['TodoWrite', { todos: [] }],
    ['TaskStop', { task_id: 'background-shell' }],
    ['WebFetch', { url: 'https://example.invalid', prompt: 'hello' }],
    ['WebSearch', { query: 'hello' }],
    ['Task', { prompt: 'hello' }],
    ['Agent', { prompt: 'hello' }],
    ['Skill', { skill: 'enabled-skill' }],
    ['unknown-tool', { value: 'hello' }],
  ] as const)('allows sandboxed %s without approval', async (name, input) => {
    const f = await running(writerSpec());
    const result = f.tool(name, input);
    expect(f.events.filter((event) => event.kind === 'permission.requested')).toEqual([]);
    const decision = await result;
    expect(decision).toEqual({ behavior: 'allow', updatedInput: input });
    if (decision?.behavior === 'allow') expect(decision.updatedInput).toBe(input);
  });

  it.each(['mcp__x__y', 'AskUserQuestion', 'ExitPlanMode'])(
    'requests approval on every %s call',
    async (name) => {
      const f = await running(writerSpec());
      const input = { url: 'https://example.invalid', prompt: 'hello' };
      for (const decision of ['allow', 'deny'] as const) {
        const result = f.tool(name, input);
        const request = f.events.findLast((event) => event.kind === 'permission.requested');
        expect(request).toMatchObject({ tool: name, kind: 'permission.requested' });
        if (request?.kind !== 'permission.requested') throw new Error('Missing request');
        expect(await f.adapter.answerPermission(f.handle, request.request_id, decision)).toEqual({
          ok: true,
        });
        expect(await result).toMatchObject({ behavior: decision });
      }
      expect(f.events.filter((event) => event.kind === 'permission.requested')).toHaveLength(2);
    },
  );

  it.each(['none', 'inherit'] as const)(
    'sets sandbox and file permission rules in %s mode and keeps the ask hook',
    async (mode) => {
      const spec = writerSpec();
      if (mode === 'inherit')
        spec.extensions = {
          mode,
          overrides: {
            disabled_mcp_servers: ['blocked'],
            disabled_plugins: [],
            disabled_skills: [],
            disable_apps: false,
            disable_hooks: true,
          },
        };
      const f = await running(spec);
      const entries = spec.sandbox!.protected_entries;
      expect(f.options.tools).toEqual({ type: 'preset', preset: 'claude_code' });
      expect(f.options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code' });
      expect(f.options.sandbox).toMatchObject({
        enabled: true,
        failIfUnavailable: true,
        autoAllowBashIfSandboxed: false,
        allowUnsandboxedCommands: false,
        excludedCommands: [],
        filesystem: {
          allowWrite: [spec.cwd],
          denyWrite: entries.map((entry) => entry.path),
          denyRead: [entries[0]!.path],
          disabled: false,
        },
      });
      expect(f.options.settings).toMatchObject({
        permissions: {
          deny: expect.arrayContaining([
            ...entries.flatMap((entry) => [`Edit(/${entry.path})`, `Edit(/${entry.path}/**)`]),
            `Read(/${entries[0]!.path})`,
            `Read(/${entries[0]!.path}/**)`,
          ]),
        },
      });
      if (mode === 'inherit')
        expect(f.options.settings).toMatchObject({
          deniedMcpServers: [{ serverName: 'blocked' }],
          disableAllHooks: true,
        });
      const hook = f.options.hooks!.PreToolUse![0]!;
      expect(hook.matcher).toBeUndefined();
      expect(
        await hook.hooks[0]!(
          {
            hook_event_name: 'PreToolUse',
            tool_name: 'mcp__test__tool',
            tool_input: {},
            tool_use_id: 'tool',
            session_id: 'native',
            transcript_path: '',
            cwd: spec.cwd,
          },
          'tool',
          { signal: new AbortController().signal },
        ),
      ).toMatchObject({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' },
      });
    },
  );

  it('turns off each inherited sandbox switch that lets a command leave the sandbox', () => {
    const spec = writerSpec();
    spec.extensions = {
      mode: 'inherit',
      overrides: {
        disabled_mcp_servers: [],
        disabled_plugins: [],
        disabled_skills: [],
        disable_apps: false,
        disable_hooks: false,
      },
    };
    expect(
      buildClaudeOptions(spec, { pathToClaudeCodeExecutable: 'fake-claude' }).sandbox,
    ).toMatchObject({
      allowUnsandboxedCommands: false,
      allowAppleEvents: false,
      allowNestedUserNamespaces: false,
      enableWeakerNetworkIsolation: false,
      network: { allowAllUnixSockets: false },
      filesystem: { disabled: false },
    });
  });

  it.each([
    ['Bash', { command: 'echo hello', dangerouslyDisableSandbox: true }],
    ['Read', { file_path: '../private/secret' }],
    ['Read', { file_path: 'private-link/secret' }],
    ['Read', { file_path: 'dangling-link/new/secret' }],
    ['Glob', { path: '../private', pattern: '**/*' }],
    ['Grep', { path: '../private/secret', pattern: 'secret' }],
    ['Write', { file_path: 'private-link/new/file', content: 'bad' }],
    ['Edit', { file_path: '.git/config', old_string: '', new_string: 'bad' }],
    ['MultiEdit', { file_path: '../source/file', edits: [] }],
    ['NotebookEdit', { notebook_path: '../source/file.ipynb', new_source: 'bad' }],
    ['Write', { file_path: '../outside/new/file', content: 'bad' }],
    ['Edit', { file_path: 'outside-link/file', old_string: '', new_string: 'bad' }],
    ['Write', { file_path: '../work-sibling/file', content: 'bad' }],
    ['Write', { content: 'missing target' }],
  ])('denies %s %j before asking for permission', async (name, input) => {
    const f = await running();
    expect(await f.tool(name as string, input as Record<string, unknown>)).toMatchObject({
      behavior: 'deny',
    });
    expect(f.events.filter((event) => event.kind.startsWith('permission.'))).toEqual([]);
  });

  it.each(['cancel', 'end', 'abort'] as const)(
    'denies pending permissions on %s before turn completion',
    async (action) => {
      const spec = writerSpec();
      spec.permission_mode = 'ask';
      const f = await running(spec);
      const abort = new AbortController();
      const result = f.tool('Bash', { command: 'touch hello' }, abort.signal);
      expect(f.events.some((event) => event.kind === 'permission.requested')).toBe(true);
      if (action === 'cancel') await f.adapter.cancel(f.handle, Date.now() + 1000);
      else if (action === 'end') {
        f.end();
        await f.completed;
      } else abort.abort();
      expect(await result).toMatchObject({ behavior: 'deny' });
      expect(f.events.filter((event) => event.kind === 'permission.resolved')).toEqual([
        expect.objectContaining({ decision: 'deny' }),
      ]);
      if (action !== 'abort') {
        expect(f.events.at(-1)?.kind).toBe('turn.completed');
        const before = f.events.length;
        expect(await f.tool('Bash', { command: 'echo late' })).toMatchObject({
          behavior: 'deny',
        });
        expect(f.events).toHaveLength(before);
      }
    },
  );
});

describe('Claude workbench permission modes', () => {
  const PLAN_DENIAL = 'Plan mode is on: read and plan only, then call ExitPlanMode with the plan.';
  const edit = { file_path: 'file', old_string: 'a', new_string: 'b' };
  const modeOptions = (permission_mode?: SessionSpec['permission_mode'], user_session?: true) => {
    const spec = writerSpec();
    if (permission_mode) spec.permission_mode = permission_mode;
    if (user_session) spec.user_session = user_session;
    const requestPermission = vi.fn(async (_tool: string) => ({
      behavior: 'deny' as const,
      message: 'Asked the user',
    }));
    const options = buildClaudeOptions(
      spec,
      { pathToClaudeCodeExecutable: 'fake-claude' },
      [],
      requestPermission,
    );
    const call = (tool: string, input: Record<string, unknown> = {}) =>
      options.canUseTool!(tool, input, {
        signal: new AbortController().signal,
        toolUseID: tool,
        requestId: tool,
      });
    const hook = async (tool: string, input: Record<string, unknown>) =>
      (
        (await options.hooks!.PreToolUse![0]!.hooks[0]!(
          {
            hook_event_name: 'PreToolUse',
            tool_name: tool,
            tool_input: input,
            tool_use_id: tool,
            session_id: 'native',
            transcript_path: '',
            cwd: spec.cwd,
          },
          tool,
          { signal: new AbortController().signal },
        )) as { hookSpecificOutput?: object }
      ).hookSpecificOutput;
    return { spec, options, requestPermission, call, hook };
  };
  const asked = { behavior: 'deny', message: 'Asked the user' };

  it.each([
    ['ask', 'default'],
    ['auto_edit', 'acceptEdits'],
    ['plan', 'plan'],
    ['auto', 'auto'],
    ['full_access', 'bypassPermissions'],
    [undefined, 'dontAsk'],
  ] as const)('sets the native permission mode for %s to %s', (mode, native) => {
    expect(modeOptions(mode).options.permissionMode).toBe(native);
  });

  it.each(['auto', 'full_access'] as const)(
    'refuses writes outside the writable roots in %s mode before the SDK decides',
    async (mode) => {
      const f = modeOptions(mode);
      const denied = (reason: string) => ({
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      });
      expect(
        await f.hook('Write', { file_path: path.join(f.spec.cwd, '../outside/new'), content: '' }),
      ).toEqual(denied('File writes must stay inside the writable roots'));
      expect(await f.hook('Edit', { ...edit, file_path: '.git/config' })).toEqual(
        denied('File target is protected'),
      );
      expect(await f.hook('Bash', { command: 'touch x', dangerouslyDisableSandbox: true })).toEqual(
        denied('Bash must run inside the sandbox'),
      );
    },
  );

  it('allows reads and asks before edits and shell commands in ask mode', async () => {
    const f = modeOptions('ask');
    expect(await f.call('Read', { file_path: 'file' })).toMatchObject({ behavior: 'allow' });
    expect(await f.call('Grep', { pattern: 'x' })).toMatchObject({ behavior: 'allow' });
    expect(await f.call('Edit', edit)).toEqual(asked);
    expect(await f.call('Bash', { command: 'touch x' })).toEqual(asked);
    expect(f.requestPermission.mock.calls.map(([tool]) => tool)).toEqual(['Edit', 'Bash']);
    // The sandbox denial still comes first.
    expect(
      await f.call('Read', { file_path: path.join(f.spec.cwd, 'private-link/secret') }),
    ).toMatchObject({ behavior: 'deny', message: 'File target is protected' });
    expect(f.requestPermission).toHaveBeenCalledTimes(2);
  });

  it('denies changes in plan mode and asks before leaving it', async () => {
    const f = modeOptions('plan');
    expect(await f.call('Read', { file_path: 'file' })).toMatchObject({ behavior: 'allow' });
    expect(await f.call('Edit', edit)).toEqual({ behavior: 'deny', message: PLAN_DENIAL });
    expect(await f.call('Bash', { command: 'git status; ls 2>&1 | head' })).toMatchObject({
      behavior: 'allow',
    });
    expect(await f.call('Bash', { command: 'touch x' })).toEqual({
      behavior: 'deny',
      message: PLAN_DENIAL,
    });
    expect(await f.call('ExitPlanMode', { plan: 'Do it' })).toEqual(asked);
    expect(await f.call('AskUserQuestion', { questions: [] })).toEqual(asked);
    expect(f.requestPermission.mock.calls.map(([tool]) => tool)).toEqual([
      'ExitPlanMode',
      'AskUserQuestion',
    ]);
  });

  it('switches the live query and later tool calls to a new mode', async () => {
    const spec = writerSpec();
    spec.permission_mode = 'auto_edit';
    const f = await running(spec);
    expect(f.options.permissionMode).toBe('acceptEdits');
    expect(await f.tool('Edit', edit)).toMatchObject({ behavior: 'allow' });
    expect(await f.adapter.setPermissionMode!(f.handle, 'plan')).toEqual({ ok: true });
    expect(f.stream.setPermissionMode).toHaveBeenCalledWith('plan');
    expect(await f.tool('Edit', edit)).toEqual({ behavior: 'deny', message: PLAN_DENIAL });
  });

  it.each([
    ['ask', 'default'],
    ['auto_edit', 'acceptEdits'],
    ['plan', 'plan'],
    ['auto', 'auto'],
    ['full_access', 'bypassPermissions'],
  ] as const)(
    'runs a user session in %s mode as native %s without the Pantheon sandbox',
    (mode, native) => {
      const { spec, options } = modeOptions(mode, true);
      expect(options.permissionMode).toBe(native);
      expect(options.sandbox).toBeUndefined();
      expect(options).not.toHaveProperty('allowedTools');
      const [unreadable, unwritable] = spec.sandbox!.protected_entries;
      const rules = (options.settings as { permissions: { deny: string[] } }).permissions.deny;
      expect(rules).toEqual(
        expect.arrayContaining([`Read(/${unreadable!.path})`, `Edit(/${unreadable!.path})`]),
      );
      expect(rules).not.toContain(`Edit(/${unwritable!.path})`);
    },
  );
});

describe('Claude read-only lead turns', () => {
  const READ_ONLY_DENIAL =
    'Your plan has unfinished tasks, so this lead turn is read-only: read files, run git log, git status or git diff, act through the Pantheon tools, and leave changes to the task sessions.';
  const write = { file_path: 'new.txt', content: 'x' };

  /** A live query whose turns end when the test pushes a result. */
  async function live(spec: SessionSpec) {
    const ended = Promise.withResolvers<void>();
    const messages: SDKMessage[] = [];
    let wake = () => {};
    let options!: Options;
    const stream = {
      initializationResult: async () => ({
        account: { apiProvider: 'firstParty', subscriptionType: 'max' },
      }),
      setPermissionMode: vi.fn(async () => {}),
      close: vi.fn(() => ended.resolve()),
      async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
        for (;;) {
          const woken = new Promise<boolean>((resolve) => (wake = () => resolve(false)));
          while (messages.length) yield messages.shift()!;
          if (await Promise.race([woken, ended.promise.then(() => true)])) return;
        }
      },
    };
    const query = vi.fn((args: { options?: Options }) => {
      options = args.options!;
      return stream;
    });
    const adapter = new ClaudeAdapter('fake-claude', 'test', query as never);
    const events: AgentEvent[] = [];
    const handle = await adapter.start(spec, (event) => events.push(event));
    cleanup.push(() => adapter.close(handle, Date.now() + 1000));
    let calls = 0;
    const tool = (name: string, input: Record<string, unknown> = {}) =>
      options.canUseTool!(name, input, {
        signal: new AbortController().signal,
        toolUseID: `tool-${++calls}`,
        requestId: `request-${calls}`,
        ...(name.startsWith('mcp__pantheon__') ? { mcpServer: pantheonServer } : {}),
      });
    const finish = async () => {
      const done = events.filter((event) => event.kind === 'turn.completed').length;
      messages.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        total_cost_usd: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
      } as never);
      wake();
      await vi.waitFor(() =>
        expect(events.filter((event) => event.kind === 'turn.completed')).toHaveLength(done + 1),
      );
    };
    return { adapter, handle, events, query, tool, finish };
  }

  const leadSpec = () => {
    const spec = writerSpec();
    spec.pantheon_mcp = { command: 'fake-mcp', args: [], env: {} };
    return spec;
  };

  it('allows reads, read-only git commands and Pantheon tools, then writes on the next turn', async () => {
    const f = await live(leadSpec());
    await f.adapter.send(f.handle, { turn_id: 'lead-turn', input: 'plan', read_only: true });
    const denied = { behavior: 'deny', message: READ_ONLY_DENIAL };
    expect(await f.tool('Write', write)).toEqual(denied);
    expect(await f.tool('Edit', { file_path: 'a', old_string: 'a', new_string: 'b' })).toEqual(
      denied,
    );
    expect(await f.tool('WebFetch', { url: 'https://example.invalid' })).toEqual(denied);
    for (const command of [
      'git log --oneline -3',
      'git status',
      'git diff HEAD~1 | head -20',
      'ls -la',
      'rg -n export packages',
      'find . -name "*.ts"',
    ])
      expect(await f.tool('Bash', { command })).toMatchObject({ behavior: 'allow' });
    for (const command of [
      'git log > x',
      'git commit -m change',
      'git diff --output=x',
      'git branch -D main',
      'git log; rm -rf .',
      'cat a && rm a',
      'echo $(rm a)',
      'cat < a',
      'find . -delete',
      'find . "-exec" rm {} +',
      'rg --pre=sh x',
      'rg --hostname-bin=sh x',
      'rg --hostname-bin sh x',
      'rm a',
      'cat a || rm a',
    ])
      expect(await f.tool('Bash', { command })).toEqual(denied);
    expect(await f.tool('Read', { file_path: 'answer.txt' })).toMatchObject({ behavior: 'allow' });
    expect(await f.tool('mcp__pantheon__project_read', { project_id: 'sandbox-project' })).toEqual({
      behavior: 'allow',
      updatedInput: { project_id: 'sandbox-project' },
    });
    await f.finish();

    await f.adapter.send(f.handle, { turn_id: 'next-turn', input: 'do it' });
    expect(await f.tool('Write', write)).toEqual({ behavior: 'allow', updatedInput: write });
    expect(await f.tool('Bash', { command: 'git commit -m change' })).toMatchObject({
      behavior: 'allow',
    });
    expect(f.query).toHaveBeenCalledTimes(1);
  });

  it('denies read-only commands whose unquoted braces, globs or parentheses expand into other words', async () => {
    const f = await live(leadSpec());
    await f.adapter.send(f.handle, { turn_id: 'lead-turn', input: 'plan', read_only: true });
    for (const command of [
      'find . -name victim -delet{e..e}',
      'find . -name victim -ex{e..e}c rm x +',
      'find . -name victim -delet?',
      'find . -name victim -delet[e]',
      'find . *',
      'ls x(e:rm-x:)',
    ])
      expect(await f.tool('Bash', { command }), command).toEqual({
        behavior: 'deny',
        message: READ_ONLY_DENIAL,
      });
    for (const command of [
      'find . -name "*.ts"',
      "grep -n 'a[0-9]{2}' notes.txt",
      'find . -name \\*.ts',
    ])
      expect(await f.tool('Bash', { command }), command).toMatchObject({ behavior: 'allow' });
  });

  it('denies an approved write whose turn became read-only while the approval waited', async () => {
    const spec = leadSpec();
    spec.permission_mode = 'ask';
    const f = await live(spec);
    await f.adapter.send(f.handle, { turn_id: 'lead-turn', input: 'plan' });
    const pending = f.tool('Write', write);
    const request = f.events.findLast((event) => event.kind === 'permission.requested');
    if (request?.kind !== 'permission.requested') throw new Error('Missing request');
    f.adapter.setTurnReadOnly(f.handle, true);
    await f.adapter.answerPermission(f.handle, request.request_id, 'allow');
    expect(await pending).toEqual({ behavior: 'deny', message: READ_ONLY_DENIAL });
    expect(f.events.at(-1)).toMatchObject({ kind: 'permission.resolved', decision: 'deny' });
  });
});

describe('Claude session-wide rules and user answers', () => {
  const requested = (events: AgentEvent[]) => {
    const request = events.findLast((event) => event.kind === 'permission.requested');
    if (request?.kind !== 'permission.requested') throw new Error('Missing request');
    return request;
  };

  it('allows a call matching an allowed rule without the permission handler', async () => {
    const spec = writerSpec();
    spec.permission_mode = 'ask';
    spec.allowed_rules = ['Bash(pnpm test)', 'WebFetch'];
    const requestPermission = vi.fn(async () => ({
      behavior: 'deny' as const,
      message: 'Asked the user',
    }));
    const options = buildClaudeOptions(
      spec,
      { pathToClaudeCodeExecutable: 'fake-claude' },
      [],
      requestPermission,
    );
    const call = (tool: string, input: Record<string, unknown>) =>
      options.canUseTool!(tool, input, {
        signal: new AbortController().signal,
        toolUseID: tool,
        requestId: tool,
      });
    const test = { command: 'pnpm test' },
      fetch = { url: 'https://example.invalid', prompt: 'read' };
    expect(await call('Bash', test)).toEqual({ behavior: 'allow', updatedInput: test });
    expect(await call('WebFetch', fetch)).toEqual({ behavior: 'allow', updatedInput: fetch });
    expect(requestPermission).not.toHaveBeenCalled();
    expect(await call('Bash', { command: 'git fetch' })).toEqual({
      behavior: 'deny',
      message: 'Asked the user',
    });
    for (const command of [
      'pnpm test && rm -rf src',
      'pnpm test; git push',
      'pnpm $(cat x)',
      'pnpm `id`',
      'pnpm test | sh',
    ])
      expect(await call('Bash', { command })).toEqual({
        behavior: 'deny',
        message: 'Asked the user',
      });
    expect(requestPermission).toHaveBeenCalledTimes(6);
    // The sandbox denial still comes first.
    expect(
      await call('Bash', { command: 'pnpm test', dangerouslyDisableSandbox: true }),
    ).toMatchObject({ behavior: 'deny', message: 'Bash must run inside the sandbox' });
  });

  it('sends the questions of AskUserQuestion and answers it with the user answers', async () => {
    const spec = writerSpec();
    spec.permission_mode = 'ask';
    const f = await running(spec);
    const questions = [
      {
        question: 'Which package manager?',
        header: 'Tooling',
        options: [
          { label: 'pnpm', description: 'Workspace default', preview: '<b>pnpm</b>' },
          { label: 'npm', description: 'Bundled with node' },
        ],
        multiSelect: false,
      },
    ];
    const result = f.tool('AskUserQuestion', { questions });
    const request = requested(f.events);
    expect((request.detail as { questions?: unknown }).questions).toEqual([
      {
        question: 'Which package manager?',
        header: 'Tooling',
        options: [
          { label: 'pnpm', description: 'Workspace default' },
          { label: 'npm', description: 'Bundled with node' },
        ],
        multiSelect: false,
      },
    ]);
    const answers = { 'Which package manager?': 'pnpm' };
    await f.adapter.answerPermission(f.handle, request.request_id, 'allow', answers);
    expect(await result).toEqual({ behavior: 'allow', updatedInput: { questions, answers } });
  });
});

describe('Claude turn wall clock and withdrawn requests', () => {
  const HOUR = 3_600_000;
  const requested = (events: AgentEvent[]) => {
    const request = events.findLast((event) => event.kind === 'permission.requested');
    if (request?.kind !== 'permission.requested') throw new Error('Missing request');
    return request;
  };
  const ended = (events: AgentEvent[]) => events.find((event) => event.kind === 'turn.completed');
  async function timed() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const spec = writerSpec();
    spec.permission_mode = 'ask';
    spec.budget = { max_turns: 1, wall_time_ms: HOUR };
    return running(spec);
  }

  it('stops the wall clock while a permission request waits and resumes it with the time left', async () => {
    try {
      const f = await timed();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      const result = f.tool('Bash', { command: 'git push' });
      await vi.advanceTimersByTimeAsync(7 * HOUR);
      expect(ended(f.events)).toBeUndefined();
      await f.adapter.answerPermission(f.handle, requested(f.events).request_id, 'allow');
      expect(await result).toMatchObject({ behavior: 'allow' });
      await vi.advanceTimersByTimeAsync(50 * 60_000 - 1);
      expect(ended(f.events)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(ended(f.events)).toMatchObject({
        status: 'failed',
        error: 'Claude turn deadline exceeded',
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
