import { expect, it, vi } from 'vitest';
import { type Session, type SignalIssue } from '@pantheon/domain';
import { checkGates } from '../../packages/control/dist/landing.js';
import * as validation from '../../packages/control/dist/validation-executor.js';
import { user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

const hour = 3_600_000;
const start = Date.UTC(2026, 3, 1);

async function signalsFixture() {
  const f = await workbenchFixture();
  const project = f.project.id;
  const clock = vi.spyOn(f.store, 'now').mockReturnValue(start);
  const head = git(f.source, 'rev-parse', 'HEAD');
  const executor = vi.spyOn(validation, 'runValidationCommand');
  function session(name: string, conductor = false) {
    return f.store.insert<Session>('sessions', {
      id: name,
      revision: 1,
      runtime: f.adapter.name,
      project_id: project,
      state: 'running',
      turn_count: 0,
      conductor: conductor || undefined,
    });
  }
  function resident() {
    const main = session('resident', true);
    f.call('project.resident.set', { project_id: project, session_id: main.id });
    return main;
  }
  async function gate(
    owner: string,
    output: string | null,
    name = 'Compile',
    commit = head,
    argv = ['check'],
  ) {
    const s = f.store.get<Session>('sessions', owner) ?? session(owner);
    executor.mockResolvedValue({
      exit_code: output === null ? 0 : 1,
      signal: null,
      duration_ms: 1,
      timedOut: false,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      log: Buffer.alloc(0),
      tail: output ?? 'passed',
      stdout_sha256: '',
      stderr_sha256: '',
      output_truncated: false,
    });
    await checkGates(
      f.control['ctx'],
      {
        key: 'session-' + owner,
        session_id: owner,
        projectId: project,
        cancelled: () => false,
        event: (kind, payload) => {
          f.store.event('session.' + kind, s, project, payload);
        },
      },
      {
        id: owner,
        revision: 1,
        path: f.source,
        project_id: project,
        kind: 'in_place',
        owner,
        ownership_epoch: 1,
      },
      f.source,
      [{ name, argv }],
      commit,
    );
  }
  const issues = (source: SignalIssue['source']) =>
    f.store
      .statement("SELECT data FROM signal_issues WHERE data->>'$.source'=? ORDER BY rowid")
      .all(source)
      .map((row) => JSON.parse(String(row.data)) as SignalIssue);
  const events = (kind: string) => f.store.kindEvents(project, [kind]);
  return { ...f, clock, gate, resident, issues, events, head, projectId: project };
}

it('counts normalized failures, wakes on distinct sources and reopens the resolved row', async () => {
  const f = await signalsFixture();
  const main = f.resident();
  const failure = (n: number) =>
    `Error: file ${n === 1 ? '/src/left' : '/tmp/right'} hash ${n === 1 ? 'abcdefa' : 'bacdefa'} says "${n === 1 ? 'first' : 'second'}" at line ${n}`;
  await f.gate('author', failure(1));
  expect(f.issues('gate_repeat')).toMatchObject([{ count: 1 }]);
  const first = f.issues('gate_repeat')[0]!;
  await f.gate('author', failure(2));
  expect(f.events('signal.opened')).toEqual([]);
  expect(f.events('resident.woken')).toEqual([]);
  await f.gate('reviewer', failure(3));
  const cause = 'signal:' + first.id;
  expect(f.events('signal.opened')).toMatchObject([
    {
      aggregate_id: first.id,
      causation_id: cause,
      payload: {
        issue_id: first.id,
        source: 'gate_repeat',
        title: first.title,
        fingerprint: first.fingerprint,
        count: 3,
      },
    },
  ]);
  expect(f.events('resident.woken')).toMatchObject([{ causation_id: cause }]);
  const notice = f.turns(main.id)[0]!.input;
  for (const field of [
    'opened',
    'gate_repeat',
    first.title,
    '3',
    failure(3),
    'fix',
    'session',
    'user',
  ])
    expect(notice).toContain(field);
  await f.gate('maintainer', failure(4));
  await f.gate('builder', failure(5));
  expect(f.events('signal.escalated')).toMatchObject([{ causation_id: cause }]);
  expect(f.issues('gate_repeat')[0]!.samples.map((s) => s.text)).toEqual([
    failure(5),
    failure(4),
    failure(3),
  ]);
  git(f.source, 'commit', '--allow-empty', '-m', 'Next change');
  f.clock.mockReturnValue(start + hour);
  await f.gate('author', null, 'Compile', git(f.source, 'rev-parse', 'HEAD'));
  expect(f.events('signal.resolved')).toMatchObject([{ causation_id: cause }]);
  expect(f.events('resident.woken')).toHaveLength(3);
  f.clock.mockReturnValue(start + hour + 1);
  await f.gate('author', failure(6));
  expect(f.issues('gate_repeat')).toMatchObject([{ id: first.id, count: 6, state: 'resolved' }]);
  f.clock.mockReturnValue(start + hour + 2);
  await f.gate('reviewer', failure(7));
  expect(f.issues('gate_repeat')).toMatchObject([
    { id: first.id, count: 7, state: 'open', opened_at: start + hour + 2 },
  ]);
  await f.gate('author', 'Error: incompatible encoding');
  expect(f.issues('gate_repeat')).toHaveLength(2);
});

it('lists only project gate issues and permits only the user to resolve one without a wake', async () => {
  const f = await signalsFixture();
  f.resident();
  const legacy = {
    id: 'historical',
    revision: 1,
    project_id: f.projectId,
    source: 'trace_findings',
    fingerprint: 'obsolete',
  };
  f.store.insert('signal_issues', legacy);
  await f.gate('author', 'broken');
  const read = () => f.control.projectSignals(user, f.projectId).issues;
  // A failure below the opening threshold is only counted, not listed.
  expect(read()).toEqual([]);
  await f.gate('reviewer', 'broken');
  const [issue] = read();
  expect(read()).toHaveLength(1);
  const input = { project_id: f.projectId, issue_id: issue!.id };
  expect(() =>
    f.call('project.signal.resolve', input, null, { id: 'planner', role: 'planner' }),
  ).toThrow(expect.objectContaining({ code: 'permission_denied' }));
  f.call('project.signal.resolve', input);
  f.call('project.signal.resolve', input);
  expect(read()).toMatchObject([{ state: 'resolved' }]);
  expect(f.events('signal.resolved')).toMatchObject([{ causation_id: 'signal:' + issue!.id }]);
  expect(f.events('resident.woken')).toHaveLength(1);
  expect(() => f.call('project.signal.resolve', { ...input, issue_id: legacy.id })).toThrow(
    expect.objectContaining({ code: 'not_found' }),
  );
  expect(f.store.get('signal_issues', legacy.id)).toEqual(legacy);
});
