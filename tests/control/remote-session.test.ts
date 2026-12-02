import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, expect, it } from 'vitest';
import { FixtureAdapter } from '@pantheon/adapters';
import { Control, type ControlOptions } from '@pantheon/control';
import type {
  Approval,
  Project,
  Session,
  SessionSpec,
  SessionTurn,
  Workspace,
} from '@pantheon/domain';
import { command, type CommandType, type DeviceStatus } from '@pantheon/protocol';
import { ArtifactFiles, Store } from '@pantheon/store';
import type { ControlContext } from '../../packages/control/src/context.js';
import { remoteSessionSpec } from '../../packages/control/src/remote-workspace.js';
import { awaitWorkspaceReady, eventually, user } from '../helpers.js';
import { git } from './workbench-fixture.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const script = (...steps: unknown[]) =>
  `Work on the device\nfixture-script\n${JSON.stringify(steps)}`;

/** A project whose sessions can run on a device that is a directory of this machine. */
async function deviceFixture(options: ControlOptions = {}) {
  const cache = path.join(process.cwd(), 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const root = mkdtempSync(path.join(cache, 'pantheon-remote-')),
    source = path.join(root, 'project/source'),
    workspaceRoot = path.join(root, 'managed'),
    configDir = path.join(root, 'config'),
    home = path.join(root, 'device-home');
  for (const directory of [source, workspaceRoot, configDir, home])
    mkdirSync(directory, { recursive: true });
  git(source, 'init', '--quiet', '--initial-branch=main');
  writeFileSync(path.join(source, '.gitignore'), 'node_modules/\n');
  writeFileSync(path.join(source, 'answer.txt'), 'base\n');
  git(source, 'add', '.');
  git(source, 'commit', '--quiet', '-m', 'Initial files');
  writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify({
      version: 1,
      backends: [
        {
          id: 'proxy',
          protocol: 'anthropic',
          base_url: 'https://proxy.example.invalid',
          key: { env: 'PROXY_KEY' },
        },
      ],
      devices: { 'build-box': { ssh: 'builder@build-box' } },
    }),
  );
  const adapter = new FixtureAdapter(40),
    store = new Store(path.join(root, 'state/control.sqlite')),
    files = new ArtifactFiles(path.join(root, 'state/artifacts'));
  const control = new Control(store, files, [adapter], undefined, {
    workspaceRoot,
    userConfigDir: configDir,
    deviceLink: () => ({
      transport: ['/bin/sh', '-c'],
      gitUrl: (target) => target,
      withSocket: (localSocket) => ({ transport: ['/bin/sh', '-c'], socket: localSocket }),
    }),
    readProcess: () => undefined,
    ...options,
  });
  cleanups.push(async () => {
    await control.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const ctx = (control as unknown as { ctx: ControlContext }).ctx,
    devices = ctx.devices!;
  const probed = (status: Partial<DeviceStatus> = {}) =>
    devices.set('build-box', {
      id: 'build-box',
      name: 'build-box',
      ssh: 'builder@build-box',
      labels: [],
      online: true,
      checked_at: new Date().toISOString(),
      home,
      path: process.env.PATH,
      runtimes: {
        [adapter.name]: { binary: '/usr/local/bin/fixture', version: '1', logged_in: true },
      },
      tools: {},
      ...status,
    });
  probed();
  const call = <T = unknown>(
    type: CommandType,
    input: Record<string, unknown>,
    revision: number | null = null,
  ) => control.execute(user, command(user.id, type, input, revision)) as T;
  const project = await call<Project>('project.open', { name: 'Device project', roots: [source] });
  const current = (sessionId: string) => store.must<Session>('sessions', sessionId);
  const turns = (sessionId: string) =>
    store.list<SessionTurn>('session_turns').filter((turn) => turn.session_id === sessionId);
  const create = (input: string, extra: Record<string, unknown> = {}) =>
    call<Promise<Session>>('session.create', {
      project_id: project.id,
      runtime: adapter.name,
      input,
      device_id: 'build-box',
      ...extra,
    });
  const send = (sessionId: string, input: string) =>
    call('session.send', { session_id: sessionId, input }, current(sessionId).revision);
  const settle = async (session: Session) => {
    await awaitWorkspaceReady(control, session.workspace_id!);
    await eventually(
      () =>
        current(session.id).state === 'open' &&
        turns(session.id).every((turn) => !['queued', 'running'].includes(turn.state)),
      () => control.tick(),
      10000,
    );
  };
  const local = (session: Session) =>
    store.must<Workspace>('workspaces', session.workspace_id!).path;
  const deviceRepo = path.join(home, '.pantheon/remote', project.id, 'repo.git');
  const deviceWork = (session: Session) =>
    path.join(home, '.pantheon/remote', project.id, 'w', session.workspace_id!);
  return {
    ctx,
    store,
    control,
    adapter,
    call,
    project,
    source,
    probed,
    create,
    send,
    settle,
    turns,
    current,
    local,
    home,
    deviceRepo,
    deviceWork,
  };
}

const read = (directory: string, file: string) => readFileSync(path.join(directory, file), 'utf8');

/** A step that holds the running turn until `release` answers it. */
const hold = { ask: { tool: 'Bash', input: { command: 'true' } } };

/** Answers the request of the hold step, so the turn goes on to its later steps. */
async function release(f: Awaited<ReturnType<typeof deviceFixture>>, session: Session) {
  const pending = () =>
    f.store
      .list<Approval>('approvals')
      .find((approval) => approval.session_id === session.id && approval.state === 'pending');
  await eventually(
    () => !!pending(),
    () => f.control.tick(),
    10000,
  );
  const approval = pending()!;
  f.call('approval.respond', { approval_id: approval.id, decision: 'approve' }, approval.revision);
}

let specFixture: ReturnType<typeof twoSessions> | undefined;
afterAll(async () => {
  if (specFixture) await (await specFixture).cleanup();
});
/** Two settled sessions on the device, shared by the tests that only compute specs from them. */
async function twoSessions() {
  const f = await deviceFixture();
  // The fixture outlives each test; afterAll removes it.
  const cleanup = cleanups.pop()!;
  const session = await f.create(script({ say: 'Ready' }));
  await f.settle(session);
  const other = await f.create(script({ say: 'Ready' }));
  await f.settle(other);
  return { f, session, other, cleanup };
}
const sharedSessions = () => (specFixture ??= twoSessions());

it('brings a file the device wrote and committed back into the local worktree', async () => {
  const f = await deviceFixture();
  const session = await f.create(
    script(
      { write: { path: 'notes.txt', text: 'written on the device\n' } },
      { commit: 'Notes written on the device' },
    ),
  );
  await f.settle(session);

  const local = f.local(session),
    device = f.deviceWork(session);
  expect(f.turns(session.id).map((turn) => turn.state)).toEqual(['completed']);
  expect(read(local, 'notes.txt')).toBe('written on the device\n');
  expect(read(device, 'notes.txt')).toBe('written on the device\n');
  expect(git(local, 'rev-parse', 'HEAD')).toBe(git(device, 'rev-parse', 'HEAD'));
  expect(git(local, 'log', '-1', '--format=%s')).toBe('Notes written on the device');
  expect(git(local, 'status', '--porcelain')).toBe('');
});

it('carries uncommitted local changes to the device and the device turn back again', async () => {
  const f = await deviceFixture();
  const session = await f.create(
    script({ write: { path: 'notes.txt', text: 'first\n' } }, { commit: 'First notes' }),
  );
  await f.settle(session);
  const local = f.local(session),
    device = f.deviceWork(session);
  writeFileSync(path.join(local, 'answer.txt'), 'changed locally\n');
  writeFileSync(path.join(local, 'draft.txt'), 'untracked locally\n');

  f.send(session.id, script({ write: { path: 'second.txt', text: 'second turn\n' } }));
  await f.settle(session);

  expect(f.turns(session.id).map((turn) => turn.state)).toEqual(['completed', 'completed']);
  for (const directory of [local, device]) {
    expect(read(directory, 'answer.txt')).toBe('changed locally\n');
    expect(read(directory, 'draft.txt')).toBe('untracked locally\n');
    expect(read(directory, 'second.txt')).toBe('second turn\n');
  }
  expect(git(local, 'status', '--porcelain')).toBe(git(device, 'status', '--porcelain'));
});

it('lets the device runtime write its worktree, temporary directory, repository objects and own metadata only', async () => {
  const { f, session } = await sharedSessions();
  const local = f.local(session),
    id = session.workspace_id!;

  const spec = remoteSessionSpec(f.ctx, f.current(session.id), {
    cwd: local,
    workspace: { id, path: local },
  } as SessionSpec);

  expect(spec.sandbox!.writable_roots).toEqual([
    f.deviceWork(session),
    path.join(path.dirname(f.deviceRepo), 'tmp', id),
    path.join(f.deviceRepo, 'objects'),
    path.join(f.deviceRepo, 'worktrees', id),
  ]);
  const work = f.deviceWork(session),
    metadata = path.join(f.deviceRepo, 'worktrees', id);
  expect(spec.sandbox!.protected_entries).toEqual([
    ...['.claude', '.codex', '.mcp.json'].map((name) => ({
      path: path.join(work, name),
      deny: 'write',
    })),
    ...['config.worktree', 'commondir', 'gitdir'].map((name) => ({
      path: path.join(metadata, name),
      deny: 'write',
    })),
    { path: path.join(work, '.git'), deny: 'write' },
  ]);
  // Git names the worktree's metadata folder after the worktree directory.
  expect(existsSync(path.join(f.deviceRepo, 'worktrees', id, 'HEAD'))).toBe(true);
});

it('lets a device session call a session tool that runs on this machine', async () => {
  const root = mkdtempSync(path.join(process.cwd(), 'node_modules/.cache/pantheon-tools-'));
  const tools = path.join(root, 'tools.mjs'),
    log = path.join(root, 'requests.log');
  // Stands for the CLI's MCP server: logs each request and answers initialize and tools/call.
  writeFileSync(
    tools,
    [
      "import { appendFileSync } from 'node:fs';",
      "import { createInterface } from 'node:readline';",
      "createInterface({ input: process.stdin }).on('line', (line) => {",
      `  appendFileSync(${JSON.stringify(log)}, line + '\\n');`,
      '  const request = JSON.parse(line);',
      '  if (request.id === undefined) return;',
      "  const result = request.method === 'initialize'",
      "    ? { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'tools', version: '1' } }",
      "    : { content: [{ type: 'text', text: 'Report recorded' }] };",
      "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');",
      '});',
    ].join('\n'),
  );
  const f = await deviceFixture({
    issueSessionCredential: (sessionId) => ({
      token_file: path.join(root, 'session-tokens', sessionId),
      daemon_url: 'http://127.0.0.1:4321',
    }),
    mcpEntry: tools,
  });
  cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
  const session = await f.create(
    script({ tool: { name: 'report', arguments: { summary: 'Done on the device' } } }),
    { purpose: 'conductor' },
  );
  await f.settle(session);

  expect(f.turns(session.id).map((turn) => turn.state)).toEqual(['completed']);
  const calls = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { method: string; params: unknown })
    .filter((request) => request.method === 'tools/call');
  expect(calls.map((request) => request.params)).toEqual([
    { name: 'report', arguments: { summary: 'Done on the device' } },
  ]);
  expect(
    f.store
      .events(0, undefined, Number.MAX_SAFE_INTEGER)
      .some(
        (event) =>
          event.kind === 'agent.tool.completed' &&
          (event.payload as { output?: unknown }).output === 'Report recorded',
      ),
  ).toBe(true);
});

it('deletes the device worktree, temporary files and sync refs when the session is discarded', async () => {
  const f = await deviceFixture();
  const session = await f.create(script({ write: { path: 'notes.txt', text: 'thrown away\n' } }));
  await f.settle(session);
  const device = f.deviceWork(session),
    tmp = device.replace('/w/', '/tmp/');
  expect(existsSync(device) && existsSync(tmp)).toBe(true);
  expect(git(f.source, 'for-each-ref', 'refs/pantheon/sync/')).not.toBe('');

  f.control.execute(
    user,
    command(user.id, 'session.discard', { session_id: session.id }, f.current(session.id).revision),
  );
  // The device deletes the worktree before the sync refs, in one script.
  await eventually(
    () => !existsSync(device) && git(f.deviceRepo, 'for-each-ref', 'refs/pantheon/sync/') === '',
    () => f.control.tick(),
    10000,
  );

  expect(existsSync(tmp) || existsSync(`${tmp}.index`)).toBe(false);
  expect(git(f.deviceRepo, 'for-each-ref', 'refs/pantheon/sync/')).toBe('');
  expect(git(f.deviceRepo, 'worktree', 'list', '--porcelain')).not.toContain(device);
  expect(git(f.source, 'for-each-ref', 'refs/pantheon/sync/')).toBe('');
});

const failure = (f: Awaited<ReturnType<typeof deviceFixture>>, turn: SessionTurn) =>
  (
    f.store
      .events(0, undefined, Number.MAX_SAFE_INTEGER)
      .find((event) => event.kind === 'turn.failed' && event.aggregate_id === turn.id)?.payload as {
      error?: string;
    }
  )?.error;

/** Starts a second turn that runs `steps` on the device once `release` answers it, and waits until it runs. */
async function slowSecondTurn(f: Awaited<ReturnType<typeof deviceFixture>>, ...steps: unknown[]) {
  const session = await f.create(script({ say: 'Ready' }));
  await f.settle(session);
  f.send(session.id, script(hold, ...steps));
  await eventually(
    () => f.turns(session.id)[1]?.state === 'running',
    () => f.control.tick(),
    10000,
  );
  return session;
}

it('fails the turn, marks the file and keeps the local version when both sides changed it', async () => {
  const f = await deviceFixture();
  const session = await slowSecondTurn(f, { write: { path: 'answer.txt', text: 'device\n' } });
  const local = f.local(session);
  writeFileSync(path.join(local, 'answer.txt'), 'local\n');
  await release(f, session);
  await f.settle(session);

  const turns = f.turns(session.id);
  expect(turns.map((turn) => turn.state)).toEqual(['completed', 'failed']);
  expect(failure(f, turns[1]!)).toContain('answer.txt');
  expect(read(local, 'answer.txt')).toMatch(/^<<<<<<<[^]*local\n[^]*device\n[^]*>>>>>>>/);
  expect(
    git(local, 'show', `refs/pantheon/sync/${session.workspace_id!}/local:answer.txt`),
  ).toContain('local');

  // The marked file is what the next turn starts from on both sides.
  f.send(session.id, script({ say: 'Look at the conflict' }));
  await f.settle(session);
  expect(f.turns(session.id).at(-1)!.state).toBe('completed');
  expect(read(f.deviceWork(session), 'answer.txt')).toBe(read(local, 'answer.txt'));
});

it('keeps the commits of this machine and the files of the device when both committed during a turn', async () => {
  const f = await deviceFixture();
  const session = await slowSecondTurn(
    f,
    { write: { path: 'notes.txt', text: 'device\n' } },
    { commit: 'Notes from the device' },
  );
  const local = f.local(session);
  writeFileSync(path.join(local, 'draft.txt'), 'local\n');
  git(local, 'add', 'draft.txt');
  git(local, 'commit', '--quiet', '-m', 'Draft from this machine');
  await release(f, session);
  await f.settle(session);

  const turns = f.turns(session.id);
  expect(turns.map((turn) => turn.state)).toEqual(['completed', 'failed']);
  expect(failure(f, turns[1]!)).toContain('both committed');
  expect(git(local, 'log', '-1', '--format=%s')).toBe('Draft from this machine');
  expect(read(local, 'notes.txt')).toBe('device\n');
  expect(git(local, 'status', '--porcelain')).toBe('?? notes.txt');
});

/** Runs `line` in a shell each time the merge of both file sets starts, after the local snapshot was taken. */
function duringMerge(f: Awaited<ReturnType<typeof deviceFixture>>, line: string) {
  beforeGit(f, ' merge-tree ', line);
}

/** Runs `line` in a shell before each git command whose arguments contain `call`. */
function beforeGit(f: Awaited<ReturnType<typeof deviceFixture>>, call: string, line: string) {
  const shims = path.join(path.dirname(f.deviceRepo), 'shims'),
    before = process.env.PATH!;
  mkdirSync(shims, { recursive: true });
  writeFileSync(
    path.join(shims, 'git'),
    `#!/bin/sh\ncase " $* " in *"${call}"*) ${line} ;; esac\nPATH='${before}' exec git "$@"\n`,
  );
  chmodSync(path.join(shims, 'git'), 0o755);
  process.env.PATH = `${shims}:${before}`;
  cleanups.unshift(async () => {
    process.env.PATH = before;
  });
}

it('fails the turn instead of writing over a file saved while the device changes are being brought back', async () => {
  const f = await deviceFixture();
  const session = await slowSecondTurn(f, { write: { path: 'notes.txt', text: 'device\n' } });
  const local = f.local(session);
  writeFileSync(path.join(local, 'mine.txt'), 'local\n');
  duringMerge(f, `printf 'saved late\\n' > '${path.join(local, 'notes.txt')}'`);
  await release(f, session);
  await f.settle(session);

  const turns = f.turns(session.id);
  expect(turns.map((turn) => turn.state)).toEqual(['completed', 'failed']);
  expect(failure(f, turns[1]!)).toContain('notes.txt');
  expect(read(local, 'notes.txt')).toBe('saved late\n');
  expect(read(local, 'mine.txt')).toBe('local\n');
  expect(git(local, 'diff', '--cached', '--name-only')).toBe('');
});
