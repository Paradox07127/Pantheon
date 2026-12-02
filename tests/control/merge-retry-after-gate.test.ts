import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as validation from '../../packages/control/dist/validation-executor.js';
import type { Project, Session } from '@pantheon/domain';
import { awaitWorkspaceReady, eventually } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

afterEach(() => {
  vi.restoreAllMocks();
});

const current = (f: Fixture, sessionId: string) => f.store.must<Session>('sessions', sessionId);

const payloads = (f: Fixture, sessionId: string, kind: string) =>
  (
    f.store.db
      .prepare('SELECT payload FROM events WHERE aggregate_id=? AND kind=? ORDER BY sequence')
      .all(sessionId, kind) as { payload: string }[]
  ).map((row) => JSON.parse(row.payload) as Record<string, unknown>);

function commit(repository: string, name: string, contents: string) {
  writeFileSync(path.join(repository, name), contents);
  git(repository, 'add', '--', name);
  git(repository, 'commit', '--quiet', '-m', `Update ${name}`);
  return git(repository, 'rev-parse', 'HEAD');
}

function gateResult(exitCode: number): validation.ValidationResult {
  return {
    exit_code: exitCode,
    signal: null,
    duration_ms: 5,
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
    log: Buffer.alloc(0),
    tail: exitCode === 0 ? 'passed' : 'failed',
    timedOut: false,
    stdout_sha256: '',
    stderr_sha256: '',
    output_truncated: false,
  };
}

/**
 * An idle session with one commit whose merge a failed gate blocked; later gate runs pass unless
 * queued otherwise.
 */
async function blockedByGate(f: Fixture) {
  const session = await f.create();
  const workspace = await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () => f.turns(session.id)[0]!.state === 'completed' && current(f, session.id).state === 'open',
    () => f.control.tick(),
  );
  await f.call<Project>(
    'project.gate.set',
    { project_id: f.project.id, root: f.source, commands: [{ name: 'Tests', argv: ['check'] }] },
    f.store.must<Project>('projects', f.project.id).revision,
  );
  const head = commit(workspace.path, 'answer.txt', 'checked\n');
  const execute = vi
    .spyOn(validation, 'runValidationCommand')
    .mockResolvedValue(gateResult(0))
    .mockResolvedValueOnce(gateResult(1));
  await f.call('session.merge', { session_id: session.id }, current(f, session.id).revision);
  await eventually(
    () => current(f, session.id).merge?.state === 'blocked',
    () => f.control.tick(),
    10000,
  );
  expect(current(f, session.id).merge).toMatchObject({ state: 'blocked', reason: 'gate_failed' });
  return { session, workspace, head, execute };
}

it('merges a gate-blocked session once a later gate run passes on the same commit', async () => {
  const f = await workbenchFixture();
  const { session, head } = await blockedByGate(f);
  await f.call('session.gates.run', { session_id: session.id }, current(f, session.id).revision);
  await eventually(
    () => current(f, session.id).outcome === 'merged',
    () => f.control.tick(),
    10000,
  );
  expect(git(f.source, 'rev-parse', 'HEAD')).toBe(head);
  expect(payloads(f, session.id, 'session.merge_started')).toEqual([
    {},
    { reason: 'gates_passed' },
  ]);
});
