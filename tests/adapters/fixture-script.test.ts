import { describe, it, expect, afterAll } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { FixtureAdapter } from '@pantheon/adapters';
import {
  NATIVE_ENV_ALLOWLIST,
  type AgentEvent,
  type SessionHandle,
  type SessionSpec,
} from '@pantheon/domain';
import { eventually } from '../helpers.js';

type Completed = Extract<AgentEvent, { kind: 'turn.completed' }>;

const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-fixture-script-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const fakeServer = fileURLToPath(new URL('./fake-mcp-server.mjs', import.meta.url));

let repositories = 0;
function repository(): string {
  const cwd = path.join(root, `repository-${++repositories}`);
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '--allow-empty', '-qm', 'initial');
  return cwd;
}
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

const spec = (
  cwd: string,
  mode: string | null = 'ok',
  overrides: Partial<SessionSpec> = {},
): SessionSpec => ({
  platform_session_id: 'script-session',
  project_id: 'script-project',
  runtime: 'fixture',
  device_id: 'local',
  role: 'writer',
  cwd,
  env_allowlist: NATIVE_ENV_ALLOWLIST,
  skills: [],
  mcp_servers: [],
  ...(mode === null
    ? {}
    : {
        pantheon_mcp: {
          command: process.execPath,
          args: [fakeServer, mode],
          env: { FAKE_TOKEN: 'session-token' },
        },
      }),
  budget: { max_turns: 1, wall_time_ms: 10000 },
  ...overrides,
});
const script = (...steps: unknown[]) =>
  `fixture-script\n${JSON.stringify(steps)}\nInbox: a report that the script ignores`;

function recorder() {
  const events: AgentEvent[] = [];
  return {
    events,
    sink: (event: AgentEvent) => void events.push(event),
    completed: () => events.filter((e): e is Completed => e.kind === 'turn.completed'),
    of: (turn_id: string) => events.filter((e) => e.turn_id === turn_id),
  };
}
async function runTurn(
  adapter: FixtureAdapter,
  handle: SessionHandle,
  r: ReturnType<typeof recorder>,
  turn_id: string,
  input: string,
): Promise<AgentEvent[]> {
  expect(await adapter.send(handle, { turn_id, input })).toMatchObject({ status: 'delivered' });
  await eventually(() => r.completed().some((e) => e.turn_id === turn_id), undefined, 10000);
  return r.of(turn_id);
}
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};
const pidOf = (event: AgentEvent | undefined): number =>
  Number(/pid=(\d+)/.exec(String(event?.kind === 'tool.completed' ? event.output : ''))?.[1]);
describe('fixture script turns', () => {
  it('says, writes and commits in order and leaves the commit in the repository', async () => {
    const cwd = repository(),
      adapter = new FixtureAdapter(),
      r = recorder();
    const handle = await adapter.start(spec(cwd), r.sink);
    try {
      const write = { write: { path: 'notes/plan.txt', text: 'alpha\n' } };
      const events = await runTurn(
        adapter,
        handle,
        r,
        'scripted',
        script({ say: 'hello' }, write, { commit: 'Add the plan' }),
      );
      expect(events.map((e) => e.kind)).toEqual([
        'message.delta',
        'tool.started',
        'tool.completed',
        'tool.started',
        'tool.completed',
        'usage.updated',
        'turn.completed',
      ]);
      expect(events[0]).toMatchObject({ text: 'hello' });
      expect(events[1]).toMatchObject({ name: 'fixture.write', input: write });
      expect(events[2]).toMatchObject({
        tool_call_id: (events[1] as { tool_call_id: string }).tool_call_id,
        ok: true,
      });
      expect(events[3]).toMatchObject({ name: 'fixture.commit' });
      expect(events[4]).toMatchObject({ ok: true });
      expect(events.at(-1)).toMatchObject({ status: 'completed' });
      expect(readFileSync(path.join(cwd, 'notes/plan.txt'), 'utf8')).toBe('alpha\n');
      expect(git(cwd, 'log', '-1', '--format=%s')).toBe('Add the plan');
      expect(git(cwd, 'show', '--name-only', '--format=', 'HEAD')).toBe('notes/plan.txt');
      expect(git(cwd, 'status', '--porcelain')).toBe('');
      expect(r.events.map((e) => e.provider_sequence)).toEqual(r.events.map((_, i) => i + 1));
    } finally {
      await adapter.close(handle, Date.now() + 10000);
    }
  });

  it('calls Pantheon MCP tools through one server process per turn and closes it', async () => {
    const cwd = repository(),
      adapter = new FixtureAdapter(),
      r = recorder();
    const handle = await adapter.start(spec(cwd), r.sink);
    try {
      const events = await runTurn(
        adapter,
        handle,
        r,
        'tools',
        script(
          { tool: { name: 'report', arguments: { kind: 'done', text: 'finished' } } },
          { tool: { name: 'project_read', arguments: {} } },
        ),
      );
      expect(events.map((e) => e.kind)).toEqual([
        'tool.started',
        'tool.completed',
        'tool.started',
        'tool.completed',
        'usage.updated',
        'turn.completed',
      ]);
      expect(events[0]).toMatchObject({ name: 'report' });
      expect(events[1]).toMatchObject({
        ok: true,
        output: expect.stringContaining(
          'report {"kind":"done","text":"finished"} token=session-token',
        ),
      });
      expect(events[2]).toMatchObject({ name: 'project_read' });
      expect(events.at(-1)).toMatchObject({ status: 'completed' });
      const pid = pidOf(events[1]);
      expect(pidOf(events[3])).toBe(pid);
      expect(alive(pid)).toBe(false);
    } finally {
      await adapter.close(handle, Date.now() + 10000);
    }
  });

  it('refuses to write outside the working directory', async () => {
    const cwd = repository(),
      outside = path.join(root, `outside-${repositories}`);
    mkdirSync(outside);
    symlinkSync(outside, path.join(cwd, 'linked'));
    for (const target of [
      '../escaped.txt',
      path.join(outside, 'absolute.txt'),
      'linked/through-link.txt',
    ]) {
      const adapter = new FixtureAdapter(),
        r = recorder();
      const handle = await adapter.start(spec(cwd), r.sink);
      try {
        await runTurn(
          adapter,
          handle,
          r,
          'escape',
          script({ write: { path: target, text: 'escaped' } }, { say: 'never said' }),
        );
        expect(r.completed()[0], target).toMatchObject({ status: 'failed' });
        expect(r.events.some((e) => e.kind === 'message.delta')).toBe(false);
      } finally {
        await adapter.close(handle, Date.now() + 10000);
      }
    }
    expect(existsSync(path.join(root, 'escaped.txt'))).toBe(false);
    expect(existsSync(path.join(outside, 'absolute.txt'))).toBe(false);
    expect(existsSync(path.join(outside, 'through-link.txt'))).toBe(false);
  });
});
