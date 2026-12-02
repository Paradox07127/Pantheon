import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AcpAdapter, acpProfiles, FixtureAdapter } from '@pantheon/adapters';
import type { HarnessAdapter } from '@pantheon/domain';
import { command } from '@pantheon/protocol';
import { fixture, user } from '../helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

it('lists ACP capabilities and unknown login alongside every native preflight field', async () => {
  const f = await fixture();
  cleanups.push(f.close);
  const grok = new AcpAdapter({ name: 'grok', profile: acpProfiles.grok!, version: '1.0.77' });
  const native = {
    installed: false,
    version: null,
    min_version: '2.0.0',
    version_ok: null,
    auth: { state: 'logged_out' as const, reason: 'Sign in first' },
    error: 'Login required',
  };
  f.control.adapters.set('grok', grok);
  f.control.adapters.set(
    'claude',
    Object.assign(new FixtureAdapter(), {
      name: 'claude',
      preflight: async () => native,
    }),
  );
  const statuses = await f.control.runtimeStatus(user, true);
  expect(statuses.map((status) => status.runtime)).toEqual([
    'fixture',
    'grok',
    'claude',
    'codex',
    'opencode',
    'agy',
    'dsh',
    'muse',
    'cursor',
    'copilot',
    'gemini',
    'kilo',
    'cline',
    'qwen',
    'kimi',
    'goose',
    'openhands',
    'auggie',
    'kiro',
    'junie',
    'devin',
    'vibe',
    'hermes',
    'omp',
    'codebuddy',
    'droid',
    'qoder',
  ]);
  expect(statuses[1]).toMatchObject({
    runtime: 'grok',
    version: '1.0.77',
    installed: true,
    auth: { state: 'unknown' },
    capabilities: grok.report.capabilities,
  });
  expect(statuses[2]).toMatchObject(native);
});

it('persists runtime patches, swaps or removes adapters, and refuses unknown names and agents', async () => {
  const replacement = Object.assign(new FixtureAdapter(), { name: 'grok' });
  const createRuntimeAdapter = vi.fn(async (): Promise<HarnessAdapter | undefined> => replacement);
  const directory = mkdtempSync(path.join(process.cwd(), 'node_modules/.cache/runtime-config-'));
  const f = await fixture({ controlOptions: { userConfigDir: directory, createRuntimeAdapter } });
  cleanups.push(async () => {
    await f.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const file = path.join(directory, 'config.json');
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      auto_git_init: false,
      model_families: { 'grok-': 'grok' },
      runtimes: { codex: { args: ['--verbose'] }, grok: { binary: '/old/grok', args: ['old'] } },
    }),
  );
  const set = (input: Record<string, unknown>) =>
    f.control.execute(user, command(user.id, 'runtime.config.set', input));
  await set({ runtime: 'grok', binary: '/new/grok', args: ['--verbose'] });
  expect(createRuntimeAdapter).toHaveBeenLastCalledWith('grok', {
    binary: '/new/grok',
    args: ['--verbose'],
  });
  expect(f.control.adapters.get('grok')).toBe(replacement);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
    version: 1,
    auto_git_init: false,
    model_families: { 'grok-': 'grok' },
    runtimes: {
      codex: { args: ['--verbose'] },
      grok: { binary: '/new/grok', args: ['--verbose'] },
    },
  });
  await set({ runtime: 'grok', enabled: false });
  expect(f.control.adapters.has('grok')).toBe(false);
  await set({ runtime: 'grok', enabled: true });
  expect(f.control.adapters.get('grok')).toBe(replacement);
  const before = readFileSync(file, 'utf8');
  await expect(async () => set({ runtime: 'invented' })).rejects.toThrow(
    /Unknown runtime.*invented/,
  );
  await expect(async () =>
    f.control.execute(
      { id: 'agent', role: 'planner' },
      command('agent', 'runtime.config.set', { runtime: 'grok', enabled: false }),
    ),
  ).rejects.toMatchObject({ code: 'permission_denied' });
  createRuntimeAdapter.mockRejectedValueOnce(new Error('Invalid arguments'));
  await expect(async () => set({ runtime: 'grok', args: ['invalid'] })).rejects.toThrow(
    'Invalid arguments',
  );
  expect(readFileSync(file, 'utf8')).toBe(before);
  expect(f.control.adapters.get('grok')).toBe(replacement);
});
