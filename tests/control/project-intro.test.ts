import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Principal, Project, ProjectBaseline, Session, SessionTurn } from '@pantheon/domain';
import {
  purposeSessionInstructions,
  purposeSessionTools,
} from '../../packages/control/dist/context.js';
import { fixture, user } from '../helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0)) await close();
});
const DAY = 86400000;
const now = Date.parse('2026-11-13T12:00:00Z');
async function setup() {
  const f = await fixture({ now: () => now });
  cleanups.push(() => f.close());
  const write = (name: string, contents: string | Buffer) => {
    const file = path.join(f.projectRoot, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents);
  };
  const git = (args: string[], days = 0) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
      cwd: f.projectRoot,
      encoding: 'utf8',
      timeout: 10000,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Intro fixture',
        GIT_AUTHOR_EMAIL: 'intro@example.invalid',
        GIT_COMMITTER_NAME: 'Intro fixture',
        GIT_COMMITTER_EMAIL: 'intro@example.invalid',
        GIT_AUTHOR_DATE: new Date(now - days * DAY).toISOString(),
        GIT_COMMITTER_DATE: new Date(now - days * DAY).toISOString(),
      },
    }).trim();
  rmSync(path.join(f.projectRoot, '.git'), { recursive: true });
  git(['init', '--quiet', '--initial-branch=main']);
  write('README.md', '# Notes\n');
  write('src/index.ts', 'export const read = () => 1;\n');
  write('src/data.bin', Buffer.from([0, 10, 0]));
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'Create notes'], 50);
  write('src/index.ts', 'export const read = () => 1;\nexport const write = () => 2;\n');
  write('src/cli.ts', 'read();\n');
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'Write notes'], 20);
  write('src/cli.ts', 'read();\nwrite();');
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'Use writer'], 1);
  write('src/untracked.ts', 'not counted\n');
  const { session_id: sessionId } = await f.call<Promise<{ session_id: string }>>(
    'project.intro.start',
    { project_id: f.project.id },
  );
  const principal: Principal = {
    id: `session:${sessionId}`,
    role: 'planner',
    project_id: f.project.id,
    session_id: sessionId,
    expires_at: now + 60000,
  };
  const input = {
    summary: 'Reads and writes notes.',
    sources: ['file:README.md'],
    features: [{ title: 'Read notes', text: 'Read a note.', sources: ['file:src/index.ts:1'] }],
    modules: [{ path: 'src', role: 'Reads and writes notes.', entry: 'src/index.ts' }],
    architecture: {
      nodes: [
        { id: 'cli', label: 'CLI' },
        { id: 'library', label: 'Library' },
      ],
      edges: [{ from: 'cli', to: 'library' }],
    },
    body: '## Usage\nRead a note.',
  };
  const submit = async (patch = {}, by = principal) =>
    f.call('project.intro.submit', { ...input, ...patch }, null, by);
  const read = () => f.control.projectIntroRead(user, f.project.id);
  const end = () => {
    for (const turn of f.store.list<SessionTurn>('session_turns'))
      f.store.update('session_turns', { ...turn, state: 'completed' }, turn.revision);
    for (const session of f.store.list<Session>('sessions'))
      f.store.update('sessions', { ...session, state: 'open' }, session.revision);
    for (const job of f.store.pending()) f.store.mark(job.id, 'done');
  };
  return { ...f, write, git, sessionId, principal, input, submit, read, end };
}

it('stores the measured introduction, emits its event and replaces the prior submission', async () => {
  const f = await setup();
  expect(await f.read()).toEqual({
    intro: null,
    behind: 0,
    writing_session_id: f.sessionId,
  });
  expect(await f.submit()).toEqual({ written: true });
  expect(await f.read()).toEqual({
    intro: {
      ...f.input,
      project_id: f.project.id,
      modules: [{ ...f.input.modules[0], lines: 4, commits_30d: 2 }],
      languages: [
        { name: 'TypeScript', lines: 4 },
        { name: 'Markdown', lines: 1 },
      ],
      weeks: [1, 0, 0, 0, 0, 1, 0, 1],
      heads: [{ root: realpathSync(f.projectRoot), sha: f.git(['rev-parse', 'HEAD']) }],
      session_id: f.sessionId,
      written_at: now,
    },
    behind: 0,
    writing_session_id: f.sessionId,
  });
  expect(
    f.store.events(0, f.project.id).filter((event) => event.kind === 'project.intro.written'),
  ).toMatchObject([{ payload: { project_id: f.project.id } }]);
  await f.submit({ summary: 'A revised introduction.', body: undefined });
  expect((await f.read()).intro?.summary).toBe('A revised introduction.');
  expect((await f.read()).intro).not.toHaveProperty('body');
});

it('limits submission to introduction sessions, refuses an assessment session and gives it the authoring instructions', async () => {
  const f = await setup();
  const intro = f.store.must<Session>('sessions', f.sessionId);
  expect(purposeSessionTools(intro)).toContain('project.intro.submit');
  for (const session of [
    { ...intro, intro: undefined, baseline: { baseline_id: 'baseline' } },
    { ...intro, intro: undefined },
    { ...intro, intro: undefined, review_id: 'review' },
    { ...intro, intro: undefined, change_story: { story_id: 'story' } },
  ])
    expect(purposeSessionTools(session) ?? []).not.toContain('project.intro.submit');
  const instructions = purposeSessionInstructions(intro)!;
  for (const text of [
    'first time',
    'summary',
    'features',
    'modules',
    'architecture',
    'mermaid',
    'vega-lite',
    'kline',
    'project_intro_submit',
    'draw no import edge the list lacks',
    'with no edge from every importer',
    'draw only the edges its block lists',
    'HTTP, IPC, WebSocket, processes, stores, queues',
  ])
    expect(instructions).toContain(text);
  expect(
    purposeSessionInstructions({
      ...intro,
      intro: undefined,
      baseline: { baseline_id: 'baseline' },
    }),
  ).not.toContain('project_intro_submit');
  await expect(() => f.submit({}, user)).rejects.toThrow(
    expect.objectContaining({ code: 'permission_denied' }),
  );
  f.end();
  const baseline = await f.call<Promise<ProjectBaseline>>('project.baseline.start', {
    project_id: f.project.id,
  });
  const assessment = {
    ...f.principal,
    id: `session:${baseline.session_id}`,
    session_id: baseline.session_id,
  };
  await expect(() => f.submit({}, assessment)).rejects.toThrow(
    expect.objectContaining({ code: 'permission_denied' }),
  );
  const current = f.store.must<Session>('sessions', f.sessionId);
  f.store.update('sessions', { ...current, intro: undefined }, current.revision);
  for (const role of ['planner', 'writer', 'reviewer'] as const)
    await expect(() => f.submit({}, { ...f.principal, role })).rejects.toThrow(
      expect.objectContaining({ code: 'permission_denied' }),
    );
  expect((await f.read()).intro).toBeNull();
});

it('keeps the introduction when its session is deleted and removes it with the project', async () => {
  const f = await setup();
  await f.submit();
  f.end();
  const session = f.store.must<Session>('sessions', f.sessionId);
  f.call('session.delete', { session_id: f.sessionId }, session.revision);
  expect((await f.read()).intro?.session_id).toBeNull();
  expect((await f.read()).intro?.summary).toBe(f.input.summary);
  f.call(
    'project.remove',
    { project_id: f.project.id },
    f.store.must<Project>('projects', f.project.id).revision,
  );
  expect(f.store.projectIntro(f.project.id)).toBeUndefined();
});
