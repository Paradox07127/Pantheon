import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import * as validation from '../../packages/control/dist/validation-executor.js';
import type { Project, Session } from '@pantheon/domain';
import { insideSandbox, eventually, user } from '../helpers.js';
import { git, workbenchFixture, idleSession } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

function commit(repository: string, name: string, contents: string) {
  writeFileSync(path.join(repository, name), contents);
  git(repository, 'add', '--', name);
  git(repository, 'commit', '--quiet', '-m', `Update ${name}`);
  return git(repository, 'rev-parse', 'HEAD');
}

const current = (f: Fixture, sessionId: string) => f.store.must<Session>('sessions', sessionId);

const runGates = (f: Fixture, sessionId: string) =>
  f.call<Session>('session.gates.run', { session_id: sessionId }, current(f, sessionId).revision);

const payloads = (f: Fixture, sessionId: string, kind: string) =>
  (
    f.store.db
      .prepare('SELECT payload FROM events WHERE aggregate_id=? AND kind=? ORDER BY sequence')
      .all(sessionId, kind) as { payload: string }[]
  ).map((row) => JSON.parse(row.payload) as Record<string, unknown>);

async function setGate(f: Fixture, commands: { name: string; argv: string[] }[]) {
  await f.call<Project>(
    'project.gate.set',
    { project_id: f.project.id, root: f.source, commands },
    f.store.must<Project>('projects', f.project.id).revision,
  );
}

it.skipIf(insideSandbox)(
  'runs the project gate on the worktree head without merging and reports the result',
  async () => {
    const f = await workbenchFixture();
    const { session, workspace } = await idleSession(f);
    const sourceHead = git(f.source, 'rev-parse', 'HEAD');
    await setGate(f, [
      { name: 'Prints ok', argv: [process.execPath, '-e', "process.stdout.write('ok')"] },
    ]);
    const head = commit(workspace.path, 'answer.txt', 'checked\n');
    expect(f.control.sessionGates(user, session.id)).toEqual({
      configured: true,
      commands: ['Prints ok'],
      running: false,
      last: null,
    });
    await runGates(f, session.id);
    expect(f.control.sessionGates(user, session.id).running).toBe(true);
    expect(() => runGates(f, session.id)).toThrow(
      expect.objectContaining({ code: 'resource_busy' }),
    );
    expect(() =>
      f.call('session.merge', { session_id: session.id }, current(f, session.id).revision),
    ).toThrow(expect.objectContaining({ code: 'resource_busy' }));
    await eventually(
      () => payloads(f, session.id, 'session.gate_checked').length === 1,
      () => f.control.tick(),
      10000,
    );
    expect(payloads(f, session.id, 'session.gate_checked')[0]).toMatchObject({
      workspace_id: workspace.id,
      commit: head,
      results: [{ name: 'Prints ok', exit_code: 0, timed_out: false }],
    });
    await eventually(
      () => !f.control.sessionGates(user, session.id).running,
      () => f.control.tick(),
    );
    const gates = f.control.sessionGates(user, session.id);
    expect(gates).toMatchObject({
      configured: true,
      running: false,
      last: {
        commit: head,
        results: [{ name: 'Prints ok', exit_code: 0, timed_out: false, output_tail: 'ok' }],
      },
    });
    expect(typeof gates.last?.checked_at).toBe('number');
    expect(git(f.source, 'rev-parse', 'main')).toBe(sourceHead);
    expect(current(f, session.id).merge).toBeUndefined();
    expect(current(f, session.id).outcome).toBeUndefined();
  },
);

it.skipIf(insideSandbox)('keeps the output tail of a failing gate command', async () => {
  const f = await workbenchFixture();
  const { session, workspace } = await idleSession(f);
  await setGate(f, [
    {
      name: 'Always fails',
      argv: [process.execPath, '-e', "process.stderr.write('gate broke'); process.exit(3)"],
    },
  ]);
  const head = git(workspace.path, 'rev-parse', 'HEAD');
  await runGates(f, session.id);
  await eventually(
    () => f.control.sessionGates(user, session.id).last !== null,
    () => f.control.tick(),
    10000,
  );
  const [result] = f.control.sessionGates(user, session.id).last!.results;
  expect(f.control.sessionGates(user, session.id).last!.commit).toBe(head);
  expect(result).toMatchObject({ name: 'Always fails', exit_code: 3, timed_out: false });
  expect(result!.output_tail).toContain('gate broke');
});

function validationResult(): validation.ValidationResult {
  return {
    exit_code: 0,
    signal: null,
    duration_ms: 5,
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
    log: Buffer.alloc(0),
    tail: 'new output',
    timedOut: false,
    stdout_sha256: '',
    stderr_sha256: '',
    output_truncated: false,
    tests: { passed: 41, failed: 0, skipped: 2 },
  };
}

it('repeats failed and skipped steps while carrying passed results and their test counts', async () => {
  const f = await workbenchFixture();
  const { session, workspace } = await idleSession(f);
  const commands = ['Passed', 'Failed', 'Skipped'].map((name) => ({ name, argv: ['check', name] }));
  await setGate(f, commands);
  f.call('workflow.policy.set', { project_id: f.project.id, gate_runner: 'session' });
  const head = commit(workspace.path, 'answer.txt', 'checked\n');
  const tests = { passed: 41, failed: 0, skipped: 2 };
  f.store.event('session.gate_started', session, session.project_id, { commands });
  f.store.event('session.gate_checked', session, session.project_id, {
    commit: head,
    results: [
      { ...commands[0]!, exit_code: 0, timed_out: false, duration_ms: 7, output: 'earlier', tests },
      { ...commands[1]!, exit_code: 1, timed_out: false, duration_ms: 8, output: 'failed' },
    ],
  });
  const execute = vi
    .spyOn(validation, 'runValidationCommand')
    .mockResolvedValue(validationResult());
  await f.call(
    'session.gates.run',
    { session_id: session.id, only_failed: true },
    current(f, session.id).revision,
  );
  await eventually(
    () => !f.control.sessionGates(user, session.id).running,
    () => f.control.tick(),
    10000,
  );
  expect(execute.mock.calls.map(([input]) => input.argv)).toEqual([
    commands[1]!.argv,
    commands[2]!.argv,
  ]);
  expect(payloads(f, session.id, 'session.gate_checked').at(-1)).toMatchObject({
    commit: head,
    results: [
      { name: 'Passed', carried: true, output: 'earlier', duration_ms: 7, tests },
      { name: 'Failed', exit_code: 0, tests },
      { name: 'Skipped', exit_code: 0, tests },
    ],
  });
  expect(f.control.sessionGates(user, session.id).last!.results).toMatchObject([
    { name: 'Passed', carried: true, tests },
    { name: 'Failed', tests },
    { name: 'Skipped', tests },
  ]);
  const history = f.control.sessionGatesHistory(user, session.id).runs[0]!;
  expect(history.results).toMatchObject([
    { name: 'Passed', carried: true, tests },
    { name: 'Failed', tests },
    { name: 'Skipped', tests },
  ]);
  expect(history.results.slice(1).every((result) => !result.carried)).toBe(true);
  expect(f.control.projectGatesHistory(user, f.project.id).runs[0]!.results).toEqual(
    history.results,
  );
  expect((await f.control.sessionPreflight(user, session.id)).gate.last).toBe('passed');
});

it('reports a passed gate as stale once a turn commits after it', async () => {
  const f = await workbenchFixture();
  const { session, workspace } = await idleSession(f);
  await setGate(f, [{ name: 'Check', argv: ['check'] }]);
  commit(workspace.path, 'answer.txt', 'checked\n');
  vi.spyOn(validation, 'runValidationCommand').mockResolvedValue(validationResult());
  await runGates(f, session.id);
  await eventually(
    () => !f.control.sessionGates(user, session.id).running,
    () => f.control.tick(),
    10000,
  );
  expect((await f.control.sessionPreflight(user, session.id)).gate.last).toBe('passed');
  f.call(
    'session.send',
    {
      session_id: session.id,
      input: `fixture-script\n${JSON.stringify([{ write: { path: 'more.txt', text: 'more\n' } }, { commit: 'Add more' }])}`,
    },
    current(f, session.id).revision,
  );
  await eventually(
    () => f.turns(session.id).length === 2 && f.turns(session.id)[1]!.state === 'completed',
    () => f.control.tick(),
  );
  expect(await f.control.sessionPreflight(user, session.id)).toMatchObject({
    commit_count: 2,
    gate: { last: 'stale' },
  });
});
