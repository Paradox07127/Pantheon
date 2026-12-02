import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { ChangeStory, Principal, Session, Workspace } from '@pantheon/domain';
import { awaitWorkspaceReady, eventually, user } from '../helpers.js';
import { git, workbenchFixture } from './workbench-fixture.js';

const card = (title: string, hunks: string[], extra: Record<string, unknown> = {}) => ({
  title,
  kind: 'behavior',
  surface: 'internal',
  acceptance: [0],
  before: 'Line two reads the old text',
  after: 'Line two reads the new text',
  how: [],
  hunks,
  tests: [],
  ...extra,
});

/** A workbench session whose first turn has ended, with its ready worktree and the source HEAD it started from. */
async function idleWorkbenchSession(base: (source: string) => void = () => {}) {
  const w = await workbenchFixture();
  git(w.source, 'config', 'user.name', 'Source User');
  git(w.source, 'config', 'user.email', 'source@example.invalid');
  base(w.source);
  const sourceHead = git(w.source, 'rev-parse', 'HEAD');
  const session = await w.create();
  const workspace = await awaitWorkspaceReady(w.control, session.workspace_id!);
  await eventually(
    () =>
      w.turns(session.id)[0]!.state === 'completed' &&
      w.store.must<Session>('sessions', session.id).state === 'open',
    () => w.control.tick(),
  );
  const startStory = () =>
    w.call<Promise<ChangeStory>>('change_story.start', { session_id: session.id });
  return { w, session, workspace, sourceHead, startStory };
}

function commitAnswer(repository: string, contents: string) {
  writeFileSync(path.join(repository, 'answer.txt'), contents);
  git(repository, 'commit', '--quiet', '-am', 'Update the answer');
  return git(repository, 'rev-parse', 'HEAD');
}

it('explains an unmerged workbench session from its base commit to its worktree HEAD', async () => {
  const { w, session, workspace, startStory } = await idleWorkbenchSession();
  const head = commitAnswer(workspace.path, 'explained\n');
  const story = await startStory();
  expect(story).toMatchObject({
    project_id: w.project.id,
    workbench_session_id: session.id,
    source: w.source,
    from_sha: workspace.base_sha,
    to_sha: head,
    state: 'running',
  });
  expect(story.session_id).not.toBe(session.id);
  const brief = w.turns(story.session_id!)[0]!.input;
  expect(brief).toContain(`Goal: ${session.title}\nRename the answer file and explain why`);
  expect(brief).toContain('+explained');
  expect(await startStory()).toEqual(story);

  const ready = await w.call<Promise<ChangeStory>>(
    'change_story.submit',
    {
      story_id: story.id,
      overall: { before: ['The answer is base'], after: ['The answer is explained'] },
      cards: [card('Explain the answer', ['H1'], { acceptance: [] })],
      noise: [],
    },
    null,
    storyPrincipal(w, story),
  );
  expect(ready).toMatchObject({ state: 'ready', result: { hunk_total: 1, uninterpreted: [] } });
});

const twentyLines = (edit: (n: number) => string = (n) => `line ${n}`) =>
  Array.from({ length: 20 }, (_, i) => edit(i + 1)).join('\n') + '\n';

function smallBase(source: string) {
  writeFileSync(path.join(source, 'notes.txt'), twentyLines());
  writeFileSync(path.join(source, 'readme.txt'), 'hello\n');
  git(source, 'add', '-A');
  git(source, 'commit', '--quiet', '-m', 'Base notes');
}

/** H1 adds notes.test.ts, H2 and H3 change notes.txt, H4 changes readme.txt. */
function commitSmallChange(repository: string) {
  writeFileSync(path.join(repository, 'notes.test.ts'), "it('reads line two');\n");
  writeFileSync(
    path.join(repository, 'notes.txt'),
    twentyLines((n) => (n === 2 ? 'changed 2' : n === 18 ? 'changed 18' : `line ${n}`)),
  );
  writeFileSync(path.join(repository, 'readme.txt'), 'hello world\n');
  git(repository, 'add', '-A');
  git(repository, 'commit', '--quiet', '-m', 'Change the notes');
  return git(repository, 'rev-parse', 'HEAD');
}

const smallSubmission = {
  overall: { before: ['Old notes'], after: ['New notes'] },
  cards: [
    card('Change line two', ['H1', 'H2'], { acceptance: [], tests: ['H1'] }),
    card('Greet the world', ['H4'], { acceptance: [] }),
  ],
  noise: [],
};

/** The principal of the session bound to a story. */
function storyPrincipal(
  w: Awaited<ReturnType<typeof workbenchFixture>>,
  story: ChangeStory,
): Principal {
  return {
    id: `session:${story.session_id}`,
    role: 'planner',
    project_id: w.project.id,
    session_id: story.session_id,
    expires_at: w.store.now() + 60000,
  };
}

function submitStory(
  w: Awaited<ReturnType<typeof workbenchFixture>>,
  story: ChangeStory,
  submission: unknown,
  by: Principal = storyPrincipal(w, story),
) {
  return w.call<Promise<ChangeStory>>(
    'change_story.submit',
    { story_id: story.id, ...(submission as object) },
    null,
    by,
  );
}

it('refuses a workbench session story submission from anyone but the bound session', async () => {
  const { w, session, workspace, startStory } = await idleWorkbenchSession(smallBase);
  commitSmallChange(workspace.path);
  const story = await startStory();
  const explained: Principal = {
    id: `session:${session.id}`,
    role: 'planner',
    project_id: w.project.id,
    session_id: session.id,
    expires_at: w.store.now() + 60000,
  };
  for (const by of [user, explained])
    await expect(async () => submitStory(w, story, smallSubmission, by)).rejects.toMatchObject({
      code: 'permission_denied',
    });
  expect(w.store.must<ChangeStory>('change_stories', story.id).state).toBe('running');
});

/** Runs each command the way a shell runs pasted lines: the next one runs whatever the last returned. */
function paste(cwd: string, commands: string[]) {
  for (const command of commands)
    spawnSync('sh', ['-c', command], {
      cwd,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      stdio: 'ignore',
    });
}

it('gives revert commands that stop on a dirty source checkout and commit only the reverted card', async () => {
  const { w, session, workspace, startStory } = await idleWorkbenchSession(smallBase);
  const head = commitSmallChange(workspace.path);
  w.call(
    'session.merge',
    { session_id: session.id },
    w.store.must<Session>('sessions', session.id).revision,
  );
  await eventually(
    () => w.store.must<Workspace>('workspaces', workspace.id).removed_at !== undefined,
    () => w.control.tick(),
  );
  const story = await submitStory(w, await startStory(), smallSubmission);
  const { commands } = await w.call<{ path: string; commands: string[] }>(
    'change_story.revert_patch',
    {
      story_id: story.id,
      card: 1,
    },
  );
  const notes = path.join(w.source, 'notes.txt');
  writeFileSync(notes, 'local edit\n');
  paste(w.source, commands);
  expect(git(w.source, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
  expect(git(w.source, 'rev-parse', 'HEAD')).toBe(head);
  expect(readFileSync(notes, 'utf8')).toBe('local edit\n');

  git(w.source, 'checkout', '--', 'notes.txt');
  paste(w.source, commands);
  expect(git(w.source, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
    `pantheon/revert-${head.slice(0, 7)}-card2`,
  );
  expect(git(w.source, 'show', '--name-only', '--format=%s', 'HEAD')).toBe(
    'revert: Greet the world\n\nreadme.txt',
  );
  expect(git(w.source, 'status', '--porcelain')).toBe('');
});
