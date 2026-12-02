import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { Project, ProjectRead, Session } from '@pantheon/domain';
import { fixture, user } from '../helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function defaultsFixture(managedWorkspaces = false) {
  const configRoot = mkdtempSync(path.join(os.tmpdir(), 'pantheon-defaults-config-'));
  cleanups.push(async () => rmSync(configRoot, { recursive: true, force: true }));
  mkdirSync(path.join(configRoot, '.pantheon'));
  writeFileSync(
    path.join(configRoot, '.pantheon/config.json'),
    JSON.stringify({ version: 1, model_families: { 'fixture-': 'fixture' } }),
  );
  const f = await fixture({
    managedWorkspaces,
    controlOptions: { userConfigDir: path.join(configRoot, '.pantheon') },
  });
  cleanups.push(f.close);
  const current = () => f.store.must<Project>('projects', f.project.id);
  const events = () =>
    f.store.db
      .prepare(
        "SELECT payload FROM events WHERE kind='project.session_defaults_set' ORDER BY sequence",
      )
      .all()
      .map((row) => JSON.parse((row as { payload: string }).payload) as unknown);
  return { ...f, current, events };
}

it('stores the default runtime and permission mode on the project at its revision', async () => {
  const f = await defaultsFixture(),
    before = f.current();
  const next = f.call<Project>(
    'project.sessionDefaults.set',
    { project_id: before.id, runtime: 'fixture', permission_mode: 'plan' },
    before.revision,
  );
  expect(next).toMatchObject({
    session_defaults: { runtime: 'fixture', permission_mode: 'plan' },
    revision: before.revision + 1,
  });
  expect(f.current()).toEqual(next);
  expect(f.events()).toEqual([{ runtime: 'fixture', permission_mode: 'plan' }]);
  expect(() =>
    f.call(
      'project.sessionDefaults.set',
      { project_id: before.id, runtime: 'fixture', permission_mode: 'ask' },
      before.revision,
    ),
  ).toThrowError(expect.objectContaining({ code: 'revision_conflict' }));
});

it('removes project defaults and opens a new session with composer values afterward', async () => {
  const f = await defaultsFixture(true);
  const stored = f.call<Project>(
    'project.sessionDefaults.set',
    {
      project_id: f.project.id,
      runtime: 'fixture',
      model: 'fixture-large',
      effort: 'high',
      permission_mode: 'plan',
    },
    f.project.revision,
  );
  expect(
    (f.control.projectRead(user, f.project.id) as ProjectRead).project.session_defaults,
  ).toEqual(stored.session_defaults);
  expect(() =>
    f.call('project.sessionDefaults.clear', { project_id: f.project.id }, f.project.revision),
  ).toThrowError(expect.objectContaining({ code: 'revision_conflict' }));
  expect(() =>
    f.call('project.sessionDefaults.clear', { project_id: f.project.id }, stored.revision, {
      id: 'agent',
      role: 'planner',
    }),
  ).toThrowError(expect.objectContaining({ code: 'permission_denied' }));
  f.call('project.sessionDefaults.clear', { project_id: f.project.id }, stored.revision);
  expect((f.control.projectRead(user, f.project.id) as ProjectRead).project).not.toHaveProperty(
    'session_defaults',
  );
  const session = await f.call<Session>('session.create', {
    project_id: f.project.id,
    runtime: 'fixture',
    input: 'Read the project',
  });
  expect(session.runtime).toBe('fixture');
  expect(session.permission_mode).toBe('ask');
  expect(session.requested_model).toBeUndefined();
  expect(session.requested_effort).toBeUndefined();
});
