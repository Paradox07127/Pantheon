import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexAdapter, JsonRpcProcess } from '@pantheon/adapters';
import { buildClaudeOptions } from '../../packages/adapters/src/claude.js';
import { plannerInstructions } from '../../packages/adapters/src/planner.js';
import { NATIVE_ENV_ALLOWLIST, type AgentEvent, type SessionSpec } from '@pantheon/domain';

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.restoreAllMocks();
});

function writerSpec(): SessionSpec {
  const cwd = path.join(process.cwd(), 'clone');
  return {
    platform_session_id: 'sandbox-session',
    project_id: 'sandbox-project',
    runtime: 'codex',
    device_id: 'local',
    role: 'writer',
    cwd,
    env_allowlist: NATIVE_ENV_ALLOWLIST,
    skills: [],
    mcp_servers: [],
    extensions: {
      mode: 'inherit',
      overrides: {
        disabled_mcp_servers: ['blocked', 'absent'],
        disabled_plugins: [],
        disabled_skills: [],
        disable_apps: false,
        disable_hooks: false,
      },
    },
    sandbox: {
      writable_roots: [cwd],
      protected_entries: [
        { path: path.join(process.cwd(), 'private'), deny: 'read_write' },
        { path: path.join(process.cwd(), 'source'), deny: 'write' },
        { path: path.join(cwd, '.mcp.json'), deny: 'write' },
      ],
    },
    budget: { max_turns: 2, wall_time_ms: 10000 },
  };
}

type Frame = {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};
function fakeServer(activeProfile?: string | null, reviewer?: string) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  const frames: Frame[] = [];
  const send = (frame: Frame) => child.stdout.write(JSON.stringify(frame) + '\n');
  const intercept = vi.fn<(frame: Frame) => boolean>();
  child.stdin.on('data', (data) => {
    const frame = JSON.parse(String(data)) as Frame;
    frames.push(frame);
    if (!frame.method || frame.id === undefined) return;
    if (intercept(frame)) return;
    let result: unknown;
    switch (frame.method) {
      case 'initialize':
      case 'turn/interrupt':
        result = {};
        break;
      case 'account/read':
        result = { account: { type: 'chatgpt' } };
        break;
      case 'config/read':
        result = {
          config: {
            mcp_servers: { kept: {}, 'with.dot': {}, blocked: {}, inactive: { enabled: false } },
          },
        };
        break;
      case 'plugin/installed':
        result = { marketplaces: [] };
        break;
      case 'mcpServerStatus/list':
        result = { data: [], nextCursor: null };
        break;
      case 'skills/list':
        result = { data: [] };
        break;
      case 'thread/name/set':
        result = {};
        break;
      case 'thread/start':
      case 'thread/resume':
        result = {
          thread: { id: 'sandbox-thread' },
          sandbox:
            (frame.params?.config as Record<string, unknown> | undefined)?.default_permissions ===
            ':read-only'
              ? { type: 'readOnly' }
              : { type: 'workspaceWrite', networkAccess: false },
          approvalsReviewer: reviewer ?? frame.params?.approvalsReviewer ?? 'auto_review',
          activePermissionProfile:
            activeProfile === null
              ? undefined
              : (frame.params?.config as Record<string, unknown> | undefined)?.default_permissions
                ? {
                    id:
                      activeProfile ??
                      (frame.params!.config as Record<string, unknown>).default_permissions,
                    extends: null,
                  }
                : null,
        };
        break;
      case 'turn/start':
        result = { turn: { id: 'native-turn' } };
        break;
      default:
        throw new Error(`Unexpected client request: ${frame.method}`);
    }
    send({ id: frame.id, result });
  });
  const close = vi.spyOn(JsonRpcProcess.prototype, 'close').mockImplementation(async function (
    this: JsonRpcProcess,
    deadline = Date.now() + 1000,
  ) {
    this.child.emit('close', 0, null);
    return {
      stopped: true,
      deadline,
      finished_at: new Date().toISOString(),
      evidence: { method: 'none', members: [] },
    };
  });
  return { frames, send, close, intercept, child };
}

async function opened(spec = writerSpec(), method: 'start' | 'resume' = 'start') {
  const server = fakeServer();
  const adapter = new CodexAdapter('fake-codex');
  const events: AgentEvent[] = [];
  const handle =
    method === 'start'
      ? await adapter.start(spec, (event) => events.push(event))
      : await adapter.resume(spec, 'sandbox-thread', (event) => events.push(event));
  cleanup.push(() => adapter.close(handle, Date.now() + 1000));
  return { ...server, adapter, handle, events, spec };
}

function threadParams(frames: Frame[]) {
  return frames.find((frame) => frame.method?.startsWith('thread/'))!.params!;
}
function filesystem(params: Record<string, unknown>) {
  expect(params).not.toHaveProperty('permissions');
  const name = (params.config as Record<string, unknown>).default_permissions as string;
  expect(name).toEqual(expect.any(String));
  expect(name).not.toContain('.');
  const config = params.config as Record<string, { filesystem: Record<string, string> }>;
  return config[`permissions.${name}`]!.filesystem;
}

it.each(['start', 'resume'] as const)(
  'gives a planner a protected read-only profile and planning instructions on %s',
  async (method) => {
    const spec = writerSpec();
    spec.role = 'planner';
    spec.sandbox!.writable_roots = [];
    spec.pantheon_mcp = { command: 'fake-mcp', args: [], env: {} };
    const f = await opened(spec, method);
    const params = threadParams(f.frames);
    expect.soft(params.approvalPolicy).toBe('never');
    expect.soft(params.developerInstructions).toBe(plannerInstructions(spec));
    expect(params).not.toHaveProperty('sandbox');
    expect(params.approvalsReviewer).toBe('user');
    expect(filesystem(params)).toEqual({
      ':root': 'read',
      ...Object.fromEntries(
        spec.sandbox!.protected_entries.map((entry) => [
          entry.path,
          entry.deny === 'read_write' ? 'deny' : 'read',
        ]),
      ),
    });
    expect(Object.values(filesystem(params))).not.toContain('write');
    expect(params.config).toMatchObject({
      mcp_servers: { pantheon: { enabled: true, default_tools_approval_mode: 'approve' } },
    });
  },
);

describe('Codex writer sandbox', () => {
  for (const method of ['start', 'resume'] as const) {
    it(`configures a writer on ${method}`, async () => {
      const spec = writerSpec();
      const f = await opened(spec, method);
      expect(f.frames[0]).toMatchObject({
        method: 'initialize',
        params: { capabilities: { experimentalApi: true } },
      });
      const params = threadParams(f.frames);
      expect(params.approvalPolicy).toBe('on-request');
      expect(params).not.toHaveProperty('sandbox');
      expect(params.approvalsReviewer).toBe('user');
      expect(params).not.toHaveProperty('sandboxPolicy');
      expect(params.developerInstructions).toBe(
        'Use tools inside the Pantheon permission profile. Do not request permissions outside the sandbox.',
      );
      expect(filesystem(params)).toEqual({
        ':root': 'read',
        [spec.cwd]: 'write',
        [path.join(spec.cwd, '.git')]: 'write',
        [path.join(spec.cwd, '.git/hooks')]: 'read',
        [path.join(spec.cwd, '.git/config')]: 'read',
        [path.join(process.cwd(), 'private')]: 'deny',
        [path.join(process.cwd(), 'source')]: 'read',
        [path.join(spec.cwd, '.mcp.json')]: 'read',
      });
      expect(params.config).toMatchObject({
        mcp_servers: {
          kept: { default_tools_approval_mode: 'prompt' },
          'with.dot': { default_tools_approval_mode: 'prompt' },
          blocked: { enabled: false },
        },
      });
      const servers = (params.config as { mcp_servers: Record<string, unknown> }).mcp_servers;
      expect(servers).not.toHaveProperty('inactive');
      expect(servers).not.toHaveProperty('absent');
      expect(servers.blocked).toEqual({ enabled: false });
      if (method === 'resume') expect(params.threadId).toBe('sandbox-thread');
      await f.adapter.send(f.handle, {
        turn_id: 'sandbox-turn',
        input: 'edit a file',
      });
      const turn = f.frames.find((frame) => frame.method === 'turn/start')!.params!;
      expect(turn).not.toHaveProperty('sandboxPolicy');
      expect(turn).not.toHaveProperty('sandbox');
    });
  }

  it('never reopens a protected path through overlapping roots or entries', async () => {
    const spec = writerSpec();
    const privateRoot = path.join(spec.cwd, 'private');
    const readOnly = path.join(spec.cwd, 'read-only');
    spec.sandbox!.writable_roots.push(path.join(privateRoot, 'nested'), readOnly);
    spec.sandbox!.protected_entries.push(
      { path: privateRoot, deny: 'read_write' },
      { path: privateRoot, deny: 'write' },
      { path: path.join(privateRoot, 'child'), deny: 'write' },
      { path: readOnly, deny: 'write' },
      { path: path.join(spec.cwd, '.git/config'), deny: 'read_write' },
    );
    const f = await opened(spec);
    const entries = filesystem(threadParams(f.frames));
    expect(entries[privateRoot]).toBe('deny');
    for (const [target, access] of Object.entries(entries)) {
      if (target.startsWith(`${privateRoot}/`)) expect(access).toBe('deny');
      if (target === readOnly || target.startsWith(`${readOnly}/`)) expect(access).toBe('read');
    }
    expect(entries[path.join(spec.cwd, '.git/config')]).toBe('deny');
  });

  it('denies a task writer reading other worktrees, native session records and reviews', async () => {
    const spec = writerSpec();
    const home = path.join(process.cwd(), 'home'),
      codexHome = path.join(process.cwd(), 'codex');
    const hidden = [
      path.join(process.cwd(), 'other-worktree'),
      path.join(home, '.claude/projects'),
      path.join(codexHome, 'sessions'),
      path.join(process.cwd(), 'managed/project/reviews'),
    ];
    spec.sandbox!.protected_entries.push(
      { path: path.join(home, '.claude'), deny: 'write' },
      { path: codexHome, deny: 'write' },
      ...hidden.map((target) => ({ path: target, deny: 'read_write' as const })),
    );
    const f = await opened(spec);
    const entries = filesystem(threadParams(f.frames));
    for (const target of hidden) expect(entries[target]).toBe('deny');
    expect(entries[codexHome]).toBe('read');
    expect(entries[spec.cwd]).toBe('write');
  });

  it('fails a start whose approvals are still reviewed by a Codex agent', async () => {
    const server = fakeServer(undefined, 'auto_review');
    const events: AgentEvent[] = [];
    await expect(
      new CodexAdapter('fake-codex').start(writerSpec(), (event) => events.push(event)),
    ).rejects.toThrow();
    expect(server.close).toHaveBeenCalled();
    expect(events.some((event) => event.kind === 'session.started')).toBe(false);
  });
});

describe('Codex read-only lead turns', () => {
  const turnStarts = (frames: Frame[]) =>
    frames.filter((frame) => frame.method === 'turn/start').map((frame) => frame.params!);

  it.each(['start', 'resume'] as const)(
    'selects the read-only profile for a read-only turn and the writer profile after it on %s',
    async (method) => {
      const spec = writerSpec();
      const f = await opened(spec, method);
      const params = threadParams(f.frames);
      const writer = (params.config as Record<string, unknown>).default_permissions as string;
      const readOnly = `${writer}_read`;
      const config = params.config as Record<string, { filesystem: Record<string, string> }>;
      expect(config[`permissions.${readOnly}`]!.filesystem).toEqual({
        ...filesystem(params),
        [spec.cwd]: 'read',
        [path.join(spec.cwd, '.git')]: 'read',
      });

      // Turns that never change the profile leave the field out, as before read-only turns existed.
      await f.adapter.send(f.handle, { turn_id: 'first-turn', input: 'look' });
      expect(turnStarts(f.frames).at(-1)).not.toHaveProperty('permissions');
      completed(f.send);
      await vi.waitFor(() =>
        expect(f.events.filter((event) => event.kind === 'turn.completed')).toHaveLength(1),
      );

      await f.adapter.send(f.handle, { turn_id: 'lead-turn', input: 'plan', read_only: true });
      expect(turnStarts(f.frames).at(-1)).toMatchObject({ permissions: readOnly });
      f.send(requestFrame(fileApproval, fileParams));
      expect(f.frames.at(-1)).toEqual({ id: 'approval', result: { decision: 'decline' } });
      expect(f.events.filter((event) => event.kind.startsWith('permission.'))).toEqual([]);
      completed(f.send);
      await vi.waitFor(() =>
        expect(f.events.filter((event) => event.kind === 'turn.completed')).toHaveLength(2),
      );

      await f.adapter.send(f.handle, { turn_id: 'next-turn', input: 'do it' });
      expect(turnStarts(f.frames)).toHaveLength(3);
      expect(turnStarts(f.frames).at(-1)).toMatchObject({ permissions: writer });
    },
  );
});

type Reply = (response: { result: unknown } | { error: { code: number; message: string } }) => void;

describe('JSON-RPC server request opt-in', () => {
  it('rejects requests by default and permits deferred replies only after opt-in', async () => {
    const server = fakeServer();
    const rpc = new JsonRpcProcess('fake-codex', ['app-server']);
    cleanup.push(() => rpc.close());
    const denied = vi.fn();
    rpc.on('deniedRequest', denied);
    await rpc.initialize();
    const frame = { id: 0, method: 'server/probe', params: { value: 'input' } };
    server.send(frame);
    expect(server.frames.at(-1)).toEqual({
      id: 0,
      error: { code: -32601, message: 'Pantheon has not granted this server request' },
    });
    expect(denied).toHaveBeenCalledWith(frame);

    const incoming: { frame: Frame; reply: Reply }[] = [];
    const receive = (frame: Frame, reply: Reply) => incoming.push({ frame, reply });
    rpc.on('request', receive);
    const before = server.frames.length;
    for (const id of [0, '0', 2]) server.send({ ...frame, id });
    expect(server.frames).toHaveLength(before);
    expect(incoming.map(({ frame }) => frame.id)).toEqual([0, '0', 2]);
    // A server request must not steal a client response with the same id.
    await expect(rpc.request('account/read')).resolves.toEqual({ account: { type: 'chatgpt' } });
    incoming[2]!.reply({ result: {} });
    incoming[1]!.reply({ error: { code: -32601, message: 'Unknown method' } });
    incoming[0]!.reply({ result: { accepted: true } });
    incoming[0]!.reply({ result: { accepted: false } });
    expect(server.frames.filter((frame) => !frame.method && frame.id === 0)).toEqual([
      { id: 0, error: { code: -32601, message: 'Pantheon has not granted this server request' } },
      { id: 0, result: { accepted: true } },
    ]);
    expect(server.frames.find((frame) => !frame.method && frame.id === '0')).toEqual({
      id: '0',
      error: { code: -32601, message: 'Unknown method' },
    });
    rpc.off('request', receive);
    server.send({ ...frame, id: 'after-opt-out' });
    expect(denied).toHaveBeenCalledTimes(2);
    expect(server.frames.at(-1)).toMatchObject({ id: 'after-opt-out', error: { code: -32601 } });
  });
});

const commandApproval = 'item/commandExecution/requestApproval';
const fileApproval = 'item/fileChange/requestApproval';
const mcpApproval = 'mcpServer/elicitation/request';
const commandParams = { command: 'echo hello', cwd: '/workspace', itemId: 'command-item' };
const fileParams = { itemId: 'patch-item', reason: 'Apply a patch', grantRoot: null };
const patchTarget = path.join(process.cwd(), 'clone', 'src', 'edit.ts');
/** Codex announces a patch item with its changes before it asks to apply it. */
function patchStarted(
  changes: { path: string; kind: Record<string, unknown> }[] = [
    { path: patchTarget, kind: { type: 'update', move_path: null } },
  ],
): Frame {
  return {
    method: 'item/started',
    params: {
      threadId: 'sandbox-thread',
      turnId: 'native-turn',
      item: {
        type: 'fileChange',
        id: 'patch-item',
        status: 'inProgress',
        changes: changes.map((change) => ({ ...change, diff: '-old\n+new\n' })),
      },
    },
  };
}
const mcpParams = {
  serverName: 'kept',
  mode: 'form',
  message: 'Allow tool?',
  requestedSchema: { type: 'object', properties: {} },
  _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'read', tool_params: { path: 'file' } },
};
const approvals = [
  { method: fileApproval, params: fileParams, tool: 'fileChange', field: 'decision' },
  { method: mcpApproval, params: mcpParams, tool: 'kept.read', field: 'action' },
] as const;
function requestFrame(
  method: string,
  params: Record<string, unknown>,
  id: string | number = 'approval',
) {
  return {
    id,
    method,
    params: { threadId: 'sandbox-thread', turnId: 'native-turn', startedAtMs: 1, ...params },
  };
}
async function running(spec = writerSpec()) {
  const f = await opened(spec);
  await f.adapter.send(f.handle, {
    turn_id: 'sandbox-turn',
    input: 'edit a file',
  });
  return f;
}
function permission(events: AgentEvent[]) {
  const request = events.find((event) => event.kind === 'permission.requested');
  expect(request).toBeDefined();
  if (request?.kind !== 'permission.requested') throw new Error('Missing permission request');
  return request;
}
function completed(send: (frame: Frame) => unknown, status = 'completed') {
  send({
    method: 'turn/completed',
    params: { threadId: 'sandbox-thread', turn: { id: 'native-turn', status } },
  });
}

function rawItem(item: Record<string, unknown>): Frame {
  return {
    method: 'rawResponseItem/completed',
    params: { threadId: 'sandbox-thread', turnId: 'native-turn', item },
  };
}
const refusedCall = {
  type: 'function_call',
  id: 'response-item',
  call_id: 'refused-call',
  name: 'exec_command',
  arguments: JSON.stringify({ cmd: 'ls /x' }),
};
const refusedOutput = {
  type: 'function_call_output',
  call_id: 'refused-call',
  output: 'Process exited with code 1\nOutput:\nls: /x: Operation not permitted',
};

describe('Codex raw tool events', () => {
  it.each(['start', 'resume'] as const)(
    'reports a sandbox refusal with no v2 item after %s',
    async (method) => {
      const f = await opened(writerSpec(), method);
      await f.adapter.send(f.handle, {
        turn_id: 'sandbox-turn',
        input: 'list /x',
      });
      f.send(rawItem(refusedCall));
      f.send(rawItem(refusedOutput));
      expect(f.events.filter((event) => event.kind.startsWith('tool.'))).toEqual([]);
      completed(f.send);
      expect(f.events.filter((event) => event.kind.startsWith('tool.'))).toEqual([
        expect.objectContaining({
          kind: 'tool.started',
          tool_call_id: refusedCall.call_id,
          name: 'exec_command',
          input: { cmd: 'ls /x' },
          turn_id: 'sandbox-turn',
          native_type: 'rawResponseItem/completed',
        }),
        expect.objectContaining({
          kind: 'tool.completed',
          tool_call_id: refusedCall.call_id,
          ok: false,
          output: { text: refusedOutput.output },
          turn_id: 'sandbox-turn',
          native_type: 'rawResponseItem/completed',
        }),
      ]);
      expect(f.events.at(-1)?.kind).toBe('turn.completed');
      expect(f.events.map((event) => event.provider_sequence)).toEqual(
        f.events.map((_, index) => index + 1),
      );
    },
  );
});

describe('Codex writer approvals', () => {
  it.each([
    { method: commandApproval, params: commandParams, result: { decision: 'decline' } },
    {
      method: commandApproval,
      params: { additionalPermissions: {} },
      result: { decision: 'decline' },
    },
    {
      method: commandApproval,
      params: { additionalPermissions: { fileSystem: { write: ['/outside'] } } },
      result: { decision: 'decline' },
    },
    {
      method: commandApproval,
      params: { networkApprovalContext: { host: 'example.invalid', protocol: 'https' } },
      result: { decision: 'decline' },
    },
    {
      method: commandApproval,
      params: { reason: 'command failed; retry without sandbox?' },
      result: { decision: 'decline' },
    },
    { method: fileApproval, params: { grantRoot: '/outside' }, result: { decision: 'decline' } },
    {
      method: 'item/permissions/requestApproval',
      params: { permissions: { network: { enabled: true } } },
      result: { permissions: {} },
    },
    { method: mcpApproval, params: { ...mcpParams, _meta: {} }, result: { action: 'decline' } },
    {
      method: mcpApproval,
      params: { ...mcpParams, _meta: { codex_approval_kind: 'tool_suggestion' } },
      result: { action: 'decline' },
    },
  ])(
    'declines $method $params without requesting permission',
    async ({ method, params, result }) => {
      const f = await running();
      f.send(requestFrame(method, params));
      expect(f.frames.at(-1)).toEqual({ id: 'approval', result });
      expect(f.events.filter((event) => event.kind.startsWith('permission.'))).toEqual([]);
    },
  );

  for (const { method, params, tool, field } of approvals) {
    it.each(['allow', 'deny'] as const)(
      `waits for %s on ${method} and answers once`,
      async (decision) => {
        const f = await running();
        f.send(patchStarted());
        const frame = requestFrame(
          method,
          { additionalPermissions: null, networkApprovalContext: null, ...params },
          0,
        );
        const before = f.frames.length;
        f.send(frame);
        expect(f.frames).toHaveLength(before);
        const request = permission(f.events);
        expect(request).toMatchObject({
          tool,
          turn_id: 'sandbox-turn',
          detail: { input: frame.params },
        });
        if ('itemId' in params)
          expect(request.detail).toHaveProperty('tool_call_id', params.itemId);
        else expect(request.detail).not.toHaveProperty('tool_call_id');
        expect(
          await f.adapter.answerPermission({ ...f.handle }, request.request_id, decision),
        ).toMatchObject({ ok: false });
        expect(
          await f.adapter.answerPermission(f.handle, 'unknown-request', decision),
        ).toMatchObject({ ok: false });
        expect(await f.adapter.answerPermission(f.handle, request.request_id, decision)).toEqual({
          ok: true,
        });
        expect(f.frames.at(-1)).toEqual({
          id: 0,
          result: { [field]: decision === 'allow' ? 'accept' : 'decline' },
        });
        expect(f.events.filter((event) => event.kind === 'permission.resolved')).toEqual([
          expect.objectContaining({
            request_id: request.request_id,
            decision,
            turn_id: 'sandbox-turn',
          }),
        ]);
        expect(
          await f.adapter.answerPermission(f.handle, request.request_id, decision),
        ).toMatchObject({ ok: false });
        expect(f.events.map((event) => event.provider_sequence)).toEqual(
          f.events.map((_, index) => index + 1),
        );
      },
    );
  }

  const clone = path.join(process.cwd(), 'clone');
  it.each([
    ['outside the writable roots', [{ path: path.join(process.cwd(), 'outside.txt') }]],
    ['in a write-protected directory', [{ path: path.join(process.cwd(), 'source', 'x.ts') }]],
    ['on a protected file in the worktree', [{ path: path.join(clone, '.mcp.json') }]],
    ['in the worktree git hooks', [{ path: path.join(clone, '.git', 'hooks', 'pre-commit') }]],
    ['in a hidden directory', [{ path: path.join(process.cwd(), 'private', 'key') }]],
    [
      'moved out of the writable roots',
      [{ path: patchTarget, move_path: path.join(process.cwd(), 'outside.txt') }],
    ],
    ['among targets inside the worktree', [{ path: patchTarget }, { path: '/elsewhere/x' }]],
  ])('declines a file change with a target %s without asking', async (_, targets) => {
    const f = await running();
    f.send(
      patchStarted(
        targets.map((target) => ({
          path: target.path,
          kind: { type: 'update', move_path: 'move_path' in target ? target.move_path : null },
        })),
      ),
    );
    f.send(requestFrame(fileApproval, fileParams));
    expect(f.frames.at(-1)).toEqual({ id: 'approval', result: { decision: 'decline' } });
    expect(f.events.filter((event) => event.kind.startsWith('permission.'))).toEqual([]);
  });

  it.each(['completed', 'failed', 'interrupted', 'cancel', 'transport closed'])(
    'denies all pending approvals before a turn is %s',
    async (ending) => {
      const f = await running();
      f.send(patchStarted());
      for (const { method, params } of approvals) f.send(requestFrame(method, params, method));
      const requests = f.events.filter((event) => event.kind === 'permission.requested');
      expect(requests).toHaveLength(2);
      if (ending === 'cancel') await f.adapter.cancel(f.handle, Date.now() + 1000);
      else if (ending === 'transport closed') f.child.emit('close', 0, null);
      else completed(f.send, ending);
      await Promise.resolve();
      await Promise.resolve();
      for (const { method, field } of approvals) {
        expect(f.frames.filter((frame) => frame.id === method)).toEqual([
          { id: method, result: { [field]: 'decline' } },
        ]);
      }
      expect(f.events.filter((event) => event.kind === 'permission.resolved')).toEqual(
        requests.map((request) =>
          expect.objectContaining({ request_id: request.request_id, decision: 'deny' }),
        ),
      );
      expect(f.events.at(-1)?.kind).toBe('turn.completed');
      if (ending === 'cancel') {
        const interrupt = f.frames.findIndex((frame) => frame.method === 'turn/interrupt');
        for (const { method } of approvals)
          expect(f.frames.findIndex((frame) => frame.id === method)).toBeLessThan(interrupt);
      }
      for (const request of requests)
        expect(
          await f.adapter.answerPermission(f.handle, request.request_id, 'allow'),
        ).toMatchObject({ ok: false });
    },
  );
});

const userInput = 'item/tool/requestUserInput';
const databaseQuestion = {
  id: 'q1',
  header: 'Database',
  question: 'Which db?',
  isOther: true,
  isSecret: false,
  options: [
    { label: 'Postgres', description: 'A server database' },
    { label: 'SQLite', description: 'A file database' },
  ],
};
const userInputParams = { itemId: 'ask-call', isBlocking: false, questions: [databaseQuestion] };

describe('Codex user input questions', () => {
  it('turns a request into an AskUserQuestion card', async () => {
    const f = await running();
    const nameQuestion = {
      id: 'q2',
      header: 'Name',
      question: 'Project name?',
      isOther: true,
      isSecret: false,
      options: null,
    };
    f.send(
      requestFrame(userInput, { ...userInputParams, questions: [databaseQuestion, nameQuestion] }),
    );
    expect(f.frames.some((frame) => frame.id === 'approval')).toBe(false);
    const request = permission(f.events);
    expect(request).toMatchObject({
      tool: 'AskUserQuestion',
      turn_id: 'sandbox-turn',
      detail: {
        tool_call_id: 'ask-call',
        questions: [
          {
            question: 'Which db?',
            header: 'Database',
            options: databaseQuestion.options,
            multiSelect: false,
          },
          { question: 'Project name?', header: 'Name', options: [], multiSelect: false },
        ],
      },
    });
    expect(request).not.toHaveProperty('rule');
  });

  it('replies with the answers keyed by question id', async () => {
    const f = await running();
    f.send(requestFrame(userInput, userInputParams));
    const request = permission(f.events);
    expect(
      await f.adapter.answerPermission(f.handle, request.request_id, 'allow', {
        'Which db?': 'Postgres',
      }),
    ).toEqual({ ok: true });
    expect(f.frames.at(-1)).toEqual({
      id: 'approval',
      result: { answers: { q1: { answers: ['Postgres'] } } },
    });
  });
});

const childThread = 'child-thread';
const spawnCall = 'spawn-call';
function collabFrame(method: string, item: Record<string, unknown>): Frame {
  return {
    method,
    params: {
      threadId: 'sandbox-thread',
      turnId: 'native-turn',
      item: {
        type: 'collabAgentToolCall',
        senderThreadId: 'sandbox-thread',
        receiverThreadIds: [childThread],
        prompt: null,
        agentsStates: {},
        status: method === 'item/started' ? 'inProgress' : 'completed',
        ...item,
      },
    },
  };
}
function childFrame(method: string, params: Record<string, unknown>): Frame {
  return { method, params: { threadId: childThread, turnId: 'child-turn', ...params } };
}
async function spawned(prompt = 'Inspect the parser') {
  const f = await running();
  f.send(collabFrame('item/started', { id: spawnCall, tool: 'spawnAgent', prompt }));
  return f;
}
const taskEvents = (events: AgentEvent[]) =>
  events.filter((event) => event.kind.startsWith('task.'));

describe('Codex subagents', () => {
  it.each([
    { prompt: 'Inspect the parser\nThen report', description: 'Inspect the parser' },
    { prompt: 'p'.repeat(300), description: 'p'.repeat(200) },
    { prompt: null, description: '' },
  ])(
    'starts a task for each thread a spawn dispatches, described as $description',
    async ({ prompt, description }) => {
      const f = await running();
      const before = Date.now();
      f.send(
        collabFrame('item/started', {
          id: spawnCall,
          tool: 'spawnAgent',
          prompt,
          receiverThreadIds: [childThread, 'second-child'],
        }),
      );
      const tasks = taskEvents(f.events);
      expect(tasks).toEqual(
        [childThread, 'second-child'].map((id) =>
          expect.objectContaining({
            kind: 'task.started',
            turn_id: 'sandbox-turn',
            task: {
              id,
              kind: 'agent',
              tool_call_id: spawnCall,
              description,
              background: false,
              started_at: expect.any(Number),
            },
          }),
        ),
      );
      for (const task of tasks)
        if (task.kind === 'task.started')
          expect(task.task.started_at).toBeGreaterThanOrEqual(before);
    },
  );

  it.each(approvals)(
    'asks for a subagent $tool request and replies to it',
    async ({ method, params, tool, field }) => {
      const f = await spawned();
      const patch = patchStarted();
      f.send(childFrame('item/started', { item: (patch.params as { item: unknown }).item }));
      f.send(requestFrame(method, { ...params, threadId: childThread, turnId: 'child-turn' }));
      expect(f.frames.some((frame) => frame.id === 'approval')).toBe(false);
      const request = permission(f.events);
      expect(request).toMatchObject({ tool, turn_id: 'sandbox-turn' });
      if ('itemId' in params) expect(request.detail).toMatchObject({ tool_call_id: params.itemId });
      await f.adapter.answerPermission(f.handle, request.request_id, 'allow');
      expect(f.frames.at(-1)).toEqual({ id: 'approval', result: { [field]: 'accept' } });
    },
  );
});

it.each(['writer', 'reviewer', 'planner'] as const)(
  'mounts Pantheon with per-server approval for a %s on start and resume without passing its token file to the app-server',
  async (role) => {
    for (const method of ['start', 'resume'] as const) {
      const spec = writerSpec();
      spec.role = role;
      if (role === 'planner') delete spec.sandbox;
      if (role === 'reviewer') {
        spec.extensions = { mode: 'none' };
        spec.sandbox!.writable_roots = [];
      }
      spec.pantheon_mcp = {
        command: process.execPath,
        args: ['/app/apps/cli/dist/index.js', 'mcp'],
        env: {
          PANTHEON_SESSION_TOKEN_FILE: '/data/session-tokens/session',
          PANTHEON_DAEMON_URL: 'http://127.0.0.1:4321',
        },
      };
      const f = await opened(spec, method);
      expect(threadParams(f.frames).config).toMatchObject({
        mcp_servers: { pantheon: { ...spec.pantheon_mcp, default_tools_approval_mode: 'approve' } },
      });
      const env = vi.mocked(spawn).mock.calls.at(-1)![2]!.env;
      expect(env).not.toHaveProperty('PANTHEON_SESSION_TOKEN_FILE');
      expect(f.events.find((event) => event.kind === 'extensions.applied')).toMatchObject({
        loaded: { mcp_servers: expect.arrayContaining(['pantheon']) },
      });
      if (role !== 'planner') expect(threadParams(f.frames).approvalPolicy).toBe('on-request');
      else {
        const instructions = threadParams(f.frames).developerInstructions as string;
        expect(instructions).toBe(buildClaudeOptions(spec, {}).systemPrompt);
        expect(instructions).not.toContain(spec.project_id);
        expect(instructions).toContain(spec.cwd);
        for (const text of ['shell', 'files', 'read-only']) expect(instructions).toContain(text);
      }
      if (role === 'reviewer')
        expect(Object.values(filesystem(threadParams(f.frames)))).not.toContain('write');
    }
  },
);

describe('Codex turn wall clock and withdrawn requests', () => {
  const HOUR = 3_600_000;
  const ended = (events: AgentEvent[]) => events.find((event) => event.kind === 'turn.completed');
  async function timed() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const spec = writerSpec();
    spec.budget = { max_turns: 2, wall_time_ms: HOUR };
    return running(spec);
  }

  it('ends a turn with no waiting request at the wall clock limit', async () => {
    try {
      const f = await timed();
      await vi.advanceTimersByTimeAsync(HOUR + 1);
      expect(ended(f.events)).toMatchObject({
        status: 'failed',
        error: 'Codex turn deadline exceeded',
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

it.each(['start', 'resume'] as const)(
  'uses full access without changing approvals on %s',
  async (method) => {
    const f = await opened({ ...writerSpec(), permission_mode: 'full_access' }, method);
    const params = threadParams(f.frames);
    expect(params.sandbox).toBe('danger-full-access');
    expect(params.approvalPolicy).toBe('on-request');
    expect(params.approvalsReviewer).toBe('user');
    expect(params.config).not.toHaveProperty('default_permissions');
    await f.adapter.send(f.handle, { turn_id: 'full-access-turn', input: 'Work' });
    expect(f.frames.find((frame) => frame.method === 'turn/start')?.params).toMatchObject({
      sandboxPolicy: { type: 'dangerFullAccess' },
    });
  },
);

describe('Codex sessions the user opened directly', () => {
  const userSpec = (): SessionSpec => ({ ...writerSpec(), user_session: true });
  const turnStarts = (frames: Frame[]) =>
    frames.filter((frame) => frame.method === 'turn/start').map((frame) => frame.params!);

  it.each(['start', 'resume'] as const)(
    'leaves the sandbox and approvals to the user Codex config on %s',
    async (method) => {
      const f = await opened(userSpec(), method);
      const params = threadParams(f.frames);
      expect(params).not.toHaveProperty('approvalPolicy');
      expect(params).not.toHaveProperty('approvalsReviewer');
      expect(params).not.toHaveProperty('sandbox');
      expect(params.developerInstructions).not.toContain('permission profile');
      const config = params.config as Record<string, unknown>;
      expect(config).not.toHaveProperty('default_permissions');
      expect(Object.keys(config).filter((key) => key.startsWith('permissions.'))).toEqual([]);
      expect(config.mcp_servers).toEqual({ blocked: { enabled: false } });
      expect(JSON.stringify(config)).not.toMatch(/approval_mode|approvals_reviewer/);
      expect(config).not.toHaveProperty('features');
      await f.adapter.send(f.handle, { turn_id: 'user-turn', input: 'edit a file' });
      expect(turnStarts(f.frames).at(-1)).not.toHaveProperty('permissions');
      expect(turnStarts(f.frames).at(-1)).not.toHaveProperty('sandboxPolicy');
    },
  );

  it('does not start a plan mode session the server left writable', async () => {
    const server = fakeServer();
    server.intercept.mockImplementation((frame) => {
      if (frame.method !== 'thread/start') return false;
      const profile = (frame.params!.config as Record<string, unknown>).default_permissions;
      server.send({
        id: frame.id,
        result: {
          thread: { id: 'sandbox-thread' },
          sandbox: { type: 'workspaceWrite' },
          // Everything else the server reports is what the session asked for.
          approvalsReviewer: frame.params!.approvalsReviewer,
          activePermissionProfile: { id: profile },
        },
      });
      return true;
    });
    await expect(
      new CodexAdapter('fake-codex').start({ ...userSpec(), permission_mode: 'plan' }, () => {}),
    ).rejects.toThrow();
    expect(server.close).toHaveBeenCalled();
  });

  it.each([
    ['a command', commandParams, 'allow'],
    [
      'a write outside the sandbox',
      { additionalPermissions: { fileSystem: { write: ['/x'] } } },
      'allow',
    ],
    [
      'network access',
      { networkApprovalContext: { host: 'example.invalid', protocol: 'https' } },
      'allow',
    ],
    ['a retry without the sandbox', { reason: 'command failed; retry without sandbox?' }, 'deny'],
  ] as const)('asks the user about escalating %s and answers %s', async (_, params, decision) => {
    const f = await running(userSpec());
    f.send(requestFrame(commandApproval, params));
    expect(f.frames.some((frame) => frame.id === 'approval')).toBe(false);
    const request = permission(f.events);
    expect(request.tool).toBe('commandExecution');
    await f.adapter.answerPermission(f.handle, request.request_id, decision);
    expect(f.frames.at(-1)).toEqual({
      id: 'approval',
      result: { decision: decision === 'allow' ? 'accept' : 'decline' },
    });
  });

  const clone = path.join(process.cwd(), 'clone');
  const update = (target: string, move_path: string | null = null) => ({
    path: target,
    kind: { type: 'update', move_path },
  });
  it.each([
    [
      'asks about',
      'outside the writable roots',
      [update(path.join(process.cwd(), 'x'))],
      null,
      true,
    ],
    [
      'asks about',
      'in a write-protected directory',
      [update(path.join(process.cwd(), 'source', 'x'))],
      null,
      true,
    ],
    [
      'asks about',
      'in the worktree git hooks',
      [update(path.join(clone, '.git/hooks/pre-commit'))],
      null,
      true,
    ],
    ['asks about', 'with a grant root outside the roots', [update(patchTarget)], '/outside', true],
    [
      'declines',
      'in a hidden directory',
      [update(path.join(process.cwd(), 'private', 'key'))],
      null,
      false,
    ],
    [
      'declines',
      'moved into a hidden directory',
      [update(patchTarget, path.join(process.cwd(), 'private', 'key'))],
      null,
      false,
    ],
    [
      'declines',
      'with a grant root in a hidden directory',
      [update(patchTarget)],
      path.join(process.cwd(), 'private'),
      false,
    ],
  ])('%s a file change %s', async (_, __, changes, grantRoot, asked) => {
    const f = await running(userSpec());
    f.send(patchStarted(changes));
    f.send(requestFrame(fileApproval, { ...fileParams, grantRoot }));
    if (asked) {
      expect(f.frames.some((frame) => frame.id === 'approval')).toBe(false);
      expect(permission(f.events).tool).toBe('fileChange');
    } else {
      expect(f.frames.at(-1)).toEqual({ id: 'approval', result: { decision: 'decline' } });
      expect(f.events.filter((event) => event.kind.startsWith('permission.'))).toEqual([]);
    }
  });
});
