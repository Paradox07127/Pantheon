import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Project, Session, Workspace } from '@pantheon/domain';
import * as validation from '../../packages/control/dist/validation-executor.js';
import { eventually, user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

type Fixture = Awaited<ReturnType<typeof workbenchFixture>>;

const passed = (): validation.ValidationResult => ({
  exit_code: 0,
  timedOut: false,
  signal: null,
  duration_ms: 1,
  stdout: Buffer.alloc(0),
  stderr: Buffer.alloc(0),
  log: Buffer.alloc(0),
  tail: '',
  stdout_sha256: '',
  stderr_sha256: '',
  output_truncated: false,
});

/** A turn input the fixture runtime runs as these steps. */
const script = (...steps: object[]) => `fixture-script\n${JSON.stringify(steps)}`;
const writeAndCommit = script(
  { write: { path: 'notes.txt', text: 'notes\n' } },
  { commit: 'Add notes' },
);

const refusal = async (run: () => unknown) => {
  try {
    await run();
  } catch (error) {
    return error as { code: string; message: string };
  }
  throw new Error('Expected a refusal');
};

const current = (f: Fixture, id: string) => f.store.must<Session>('sessions', id);
const head = (f: Fixture) => git(f.source, 'rev-parse', 'HEAD').trim();

async function folderSession(f: Fixture, input = writeAndCommit, workspace = 'auto') {
  const session = await f.call<Promise<Session>>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input,
    workspace,
  });
  await eventually(
    () => f.turns(session.id).every((turn) => !['queued', 'running'].includes(turn.state)),
    () => f.control.tick(),
  );
  return current(f, session.id);
}

async function withGate(f: Fixture) {
  vi.spyOn(validation, 'runValidationCommand').mockResolvedValue(passed());
  await f.call(
    'project.gate.set',
    { project_id: f.project.id, root: f.source, commands: [{ name: 'check', argv: ['check'] }] },
    f.store.must<Project>('projects', f.project.id).revision,
  );
}

async function runGates(f: Fixture, id: string) {
  await f.call('session.gates.run', { session_id: id }, current(f, id).revision);
  await eventually(
    () => !f.control.sessionGates(user, id).running,
    () => f.control.tick(),
  );
}

const land = (f: Fixture, id: string) =>
  f.call<Promise<Session>>('session.merge', { session_id: id }, current(f, id).revision);

it('runs the gates of a new folder session and lands it on the current branch once they pass', async () => {
  const f = await workbenchFixture();
  await withGate(f);
  const session = await folderSession(f);
  const first = head(f);
  writeFileSync(path.join(f.source, 'notes.txt'), 'notes\nmore notes\n');
  git(f.source, 'commit', '-qam', 'Extend notes');
  expect(f.list().find((row) => row.id === session.id)?.gate).toBeUndefined();
  expect((await refusal(() => land(f, session.id))).code).toBe('gate_required');
  await runGates(f, session.id);
  expect(f.control.sessionGates(user, session.id).last?.commit).toBe(head(f));
  const preflight = await f.control.sessionPreflight(user, session.id);
  expect(preflight).toMatchObject({
    target_branch: 'main',
    commit_count: 1,
    files_changed: 1,
    gate: { last: 'passed' },
    can_merge: true,
  });
  const landed = head(f);
  await land(f, session.id);
  expect(current(f, session.id)).toMatchObject({ outcome: 'merged', state: 'closed' });
  expect(head(f)).toBe(landed);
  const file = { project_id: f.project.id, path: 'notes.txt' };
  const firstCommit = { sha: first, session_id: session.id };
  const tip = { sha: landed };
  expect((await f.control.repoFileHistory(user, file)).changes[0]).not.toHaveProperty('session_id');
  expect((await f.control.repoBlame(user, file)).chunks).toMatchObject([firstCommit, tip]);
  expect((await f.control.repoFileHistory(user, file)).changes).toMatchObject([tip, firstCommit]);
  expect(git(f.source, 'branch', '--show-current').trim()).toBe('main');
});

it('blocks landing a folder session that changes agent configuration', async () => {
  const f = await workbenchFixture();
  const session = await folderSession(f);
  mkdirSync(path.join(f.source, '.claude'));
  writeFileSync(path.join(f.source, '.claude/settings.json'), '{}\n');
  git(f.source, 'add', '-f', '.claude/settings.json');
  git(f.source, 'commit', '-qm', 'Configure the agent');
  const merged = await f.call<Promise<Session>>(
    'session.merge',
    { session_id: session.id, allow_gate_change: true },
    current(f, session.id).revision,
  );
  expect(merged.merge).toMatchObject({
    state: 'blocked',
    reason: 'protected_paths',
    conflicts: ['.claude/settings.json'],
  });
  expect(current(f, session.id).outcome).toBeUndefined();
});

it('discards a new folder session without touching its files', async () => {
  const f = await workbenchFixture();
  const session = await folderSession(f, script({ write: { path: 'kept.txt', text: 'kept\n' } }));
  await f.call('session.discard', { session_id: session.id }, session.revision);
  await eventually(
    () => current(f, session.id).outcome === 'discarded',
    () => f.control.tick(),
  );
  expect(existsSync(path.join(f.source, 'kept.txt'))).toBe(true);
  expect(f.store.must<Workspace>('workspaces', session.workspace_id!).removed_at).toBeUndefined();
  expect(f.store.pending().filter((job) => job.kind === 'workspace.remove')).toEqual([]);
});

it('lands only its own files and preserves staged and unstaged work across restart', async () => {
  const f = await workbenchFixture();
  vi.spyOn(f.store, 'now').mockReturnValue(1700000000000);
  writeFileSync(path.join(f.source, 'answer.txt'), 'staged answer\n');
  git(f.source, 'add', 'answer.txt');
  writeFileSync(path.join(f.source, 'answer.txt'), 'working answer\n');
  writeFileSync(path.join(f.source, 'staged.txt'), 'previously staged\n');
  git(f.source, 'add', 'staged.txt');
  const index = git(f.source, 'ls-files', '--stage', 'answer.txt', 'staged.txt');
  const session = await folderSession(
    f,
    script(
      { write: { path: '[draft].txt', text: 'mine\n' } },
      { write: { path: 'staged.txt', text: 'working version\n' } },
    ),
  );
  writeFileSync(path.join(f.source, 'draft.txt'), 'unrelated\n');
  await f.restart();
  await land(f, session.id);
  expect(git(f.source, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD')).toBe(
    '[draft].txt\nstaged.txt',
  );
  expect(git(f.source, 'show', 'HEAD:staged.txt')).toBe('working version');
  expect(git(f.source, 'ls-files', '--stage', 'answer.txt', 'staged.txt')).toBe(index);
  expect(git(f.source, 'diff', '--', 'answer.txt')).toContain('+working answer');
  expect(git(f.source, 'ls-files', '--others', '--exclude-standard')).toBe('draft.txt');
  expect(f.list().find((row) => row.id === session.id)?.holds_folder).toBeUndefined();
});

it('keeps a successful edit tool path across turns and refuses overlapping owners before committing', async () => {
  const f = await workbenchFixture();
  vi.spyOn(f.store, 'now').mockReturnValue(1700000000000);
  const edit = {
    tool: 'Edit',
    input: { file_path: path.join(f.source, 'answer.txt'), old_string: 'base', new_string: 'mine' },
  };
  const editor = await folderSession(f, script({ trace: edit }));
  const row = (id: string) => f.list().find((s) => s.id === id);
  expect(row(editor.id)?.holds_folder).toBe(true);
  const writer = await folderSession(
    f,
    script(
      { write: { path: 'answer.txt', text: 'changed\n' } },
      { write: { path: 'notes.txt', text: 'notes' } },
    ),
    'in_place',
  );
  expect(row(writer.id)?.holds_folder).toBe(true);
  expect(await f.control.sessionPreflight(user, writer.id)).toMatchObject({
    blocked_reason: 'shared_paths',
  });
  const before = head(f);
  await expect(land(f, writer.id)).rejects.toMatchObject({
    code: 'shared_paths',
    details: {
      paths: [{ path: 'answer.txt', sessions: [{ id: editor.id, title: editor.title }] }],
    },
    message: `Shared paths: answer.txt (${editor.id}: ${editor.title}). To land anyway, pass the confirmed paths in allow_shared_paths.`,
  });
  expect(head(f)).toBe(before);
  f.call(
    'session.send',
    {
      session_id: editor.id,
      input: script({ write: { path: 'notes.txt', text: 'shared notes' } }),
    },
    current(f, editor.id).revision,
  );
  await eventually(
    () => f.turns(editor.id).at(-1)?.state === 'completed',
    () => f.control.tick(),
  );
  const merge = (confirmed: string[], principal = user) =>
    f.call(
      'session.merge',
      {
        session_id: writer.id,
        allow_shared_paths: confirmed,
      },
      current(f, writer.id).revision,
      principal,
    );
  await expect(merge(['answer.txt'])).rejects.toMatchObject({
    code: 'shared_paths',
    details: {
      paths: [
        { path: 'answer.txt', sessions: [{ id: editor.id, title: editor.title }] },
        { path: 'notes.txt', sessions: [{ id: editor.id, title: editor.title }] },
      ],
    },
  });
  expect(head(f)).toBe(before);
  expect(
    (await refusal(() => merge(['answer.txt', 'notes.txt'], { ...user, session_id: editor.id })))
      .code,
  ).toBe('permission_denied');
  await merge(['answer.txt', 'notes.txt']);
  expect(current(f, writer.id).outcome).toBe('merged');
});

it.each([
  ['merge', 'after resolution'],
  ['cherry-pick', 'after resolution'],
  ['revert', 'after resolution'],
  ['rebase', 'after resolution'],
  ['cherry-pick', 'between sequencer steps'],
  ['revert', 'between sequencer steps'],
] as const)('preserves a resolved %s waiting for the user %s', async (operation, phase) => {
  const f = await workbenchFixture();
  vi.spyOn(f.store, 'now').mockReturnValue(1700000000000);
  git(f.source, 'checkout', '-qb', 'side');
  writeFileSync(path.join(f.source, 'answer.txt'), 'side\n');
  git(f.source, 'commit', '-qam', 'Side answer');
  const multiple = phase === 'between sequencer steps';
  if (multiple) git(f.source, 'commit', '--allow-empty', '-qm', 'Next step');
  git(f.source, 'checkout', '-q', 'main');
  writeFileSync(path.join(f.source, 'answer.txt'), 'main\n');
  git(f.source, 'commit', '-qam', 'Main answer');
  const session = await folderSession(f, script({ write: { path: 'notes.txt', text: 'session' } }));
  expect(() => git(f.source, operation, ...(multiple ? ['side^', 'side'] : ['side']))).toThrow();
  writeFileSync(path.join(f.source, 'answer.txt'), 'resolved\n');
  git(f.source, 'add', 'answer.txt');
  if (multiple) git(f.source, 'commit', '-qm', 'Resolve first step');
  const before = head(f);
  const index = git(f.source, 'ls-files', '--stage');
  await expect(land(f, session.id)).rejects.toMatchObject({
    message: expect.stringContaining(operation),
  });
  expect(head(f)).toBe(before);
  expect(git(f.source, 'ls-files', '--stage')).toBe(index);
});
