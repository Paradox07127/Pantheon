import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { Project, WorkflowPolicy } from '@pantheon/domain';
import { RETIRED_POLICY_SETTINGS, type ProjectDefaultsRead } from '@pantheon/protocol';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { sessionDefaults } from '../../packages/control/dist/user-config.js';
import { fixture, user } from '../helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function configDirectory() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-project-defaults-'));
  cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, '.pantheon');
  mkdirSync(dir);
  writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ version: 1, model_families: { 'fixture-': 'fixture' } }),
  );
  return dir;
}

async function defaultsFixture() {
  const dir = configDirectory();
  const f = await fixture({ managedWorkspaces: true, controlOptions: { userConfigDir: dir } });
  cleanups.push(f.close);
  const ctx = (f.control as unknown as { ctx: ControlContext }).ctx;
  const current = () => f.store.must<Project>('projects', f.project.id);
  const policy = () => f.control.workflowPolicy(user, f.project.id);
  const storedPolicy = () => f.store.get<WorkflowPolicy>('workflow_policies', f.project.id);
  const setGlobal = (key: string, value: unknown) =>
    f.call<ProjectDefaultsRead>('project.defaults.set', { key, value });
  return { ...f, dir, ctx, current, policy, storedPolicy, setGlobal };
}

it('follows the global values where a project has none of its own', async () => {
  const f = await defaultsFixture();
  f.setGlobal('workflow_policy', { gate_on_fail: 'stop', gate_runner: 'session' });
  f.setGlobal('session_defaults', {
    runtime: 'fixture',
    permission_mode: 'plan',
    model: 'fixture-large',
    effort: 'low',
  });
  expect(JSON.parse(readFileSync(path.join(f.dir, 'config.json'), 'utf8'))).toMatchObject({
    model_families: { 'fixture-': 'fixture' },
    project_defaults: { workflow_policy: { gate_on_fail: 'stop', gate_runner: 'session' } },
  });
  expect(f.policy()).toMatchObject({
    gate_on_fail: 'stop',
    gate_runner: 'session',
    policy_version: 0,
  });
  expect(f.policy().defaults).toMatchObject({ gate_on_fail: 'stop', gate_runner: 'session' });
  expect(sessionDefaults(f.ctx, f.current())?.permission_mode).toBe('plan');
});

it('reads the project value over the global one, also when it equals the built-in default', async () => {
  const f = await defaultsFixture();
  f.setGlobal('workflow_policy', { gate_on_fail: 'stop', gate_runner: 'session' });
  f.call(
    'workflow.policy.set',
    { project_id: f.project.id, gate_on_fail: 'stop', gate_runner: 'daemon' },
    null,
  );
  expect(f.policy()).toMatchObject({ gate_on_fail: 'stop', gate_runner: 'daemon' });
  // A value set equal to the global one stays the project's own when the global one changes.
  f.setGlobal('workflow_policy', { gate_on_fail: 'retry', gate_runner: 'session' });
  expect(f.policy()).toMatchObject({ gate_on_fail: 'stop', gate_runner: 'daemon' });
});

it('reads a configuration file whose global workflow settings still hold removed ones without them', async () => {
  const f = await defaultsFixture();
  const file = path.join(f.dir, 'config.json');
  const removed = Object.fromEntries(RETIRED_POLICY_SETTINGS.map((key) => [key, 1]));
  writeFileSync(
    file,
    JSON.stringify({
      ...JSON.parse(readFileSync(file, 'utf8')),
      project_defaults: {
        workflow_policy: { gate_on_fail: 'handback', ...removed },
        external_events: 'approve',
        usage_targets: { fixture: 500 },
      },
    }),
  );
  expect(f.policy()).toMatchObject({ gate_on_fail: 'stop' });
  for (const key of RETIRED_POLICY_SETTINGS) {
    expect(f.policy()).not.toHaveProperty(key);
    expect(f.policy().defaults).not.toHaveProperty(key);
  }
  const global = () =>
    f.control.projectDefaults(user).settings.find((entry) => entry.key === 'workflow_policy')
      ?.global;
  expect(global()).toEqual({ gate_on_fail: 'stop' });
  f.setGlobal('session_defaults', { runtime: 'fixture', permission_mode: 'ask' });
  expect(global()).toEqual({ gate_on_fail: 'stop' });
  expect(f.control.projectDefaults(user).settings.map((entry) => entry.key)).toEqual([
    'workflow_policy',
    'session_defaults',
  ]);
});

it('keeps a policy stored before global values as the project value, and absent fields follow the global ones', async () => {
  const f = await defaultsFixture();
  const otherRoot = path.join(f.root, 'other');
  mkdirSync(otherRoot);
  const other = await f.call<Project>('project.open', { name: 'other', roots: [otherRoot] });
  // A policy as a set wrote it before global values: every setting stored, none marked as its own.
  f.store.transaction(() =>
    f.store.insert<WorkflowPolicy>('workflow_policies', {
      id: other.id,
      revision: 1,
      project_id: other.id,
      policy_version: 1,
      runtime_quota_threshold: 90,
      gate_on_fail: 'handback',
      pinned: [],
    } as unknown as WorkflowPolicy),
  );
  f.setGlobal('workflow_policy', { gate_on_fail: 'retry', gate_runner: 'session' });
  expect(f.control.workflowPolicy(user, other.id)).toMatchObject({
    gate_on_fail: 'stop',
    gate_runner: 'session',
  });
  const listed = f.control
    .projectDefaults(user)
    .settings.find((entry) => entry.key === 'workflow_policy')!.overrides;
  expect(listed).toEqual([
    {
      project_id: other.id,
      name: 'other',
      value: { gate_on_fail: 'stop' },
    },
  ]);
});
