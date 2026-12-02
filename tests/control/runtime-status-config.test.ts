import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { acpProfiles, FixtureAdapter, nativeRuntimes } from '@pantheon/adapters';
import { fixture, user } from '../helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup(runtimes: Record<string, unknown>) {
  const directory = mkdtempSync(path.join(process.cwd(), 'node_modules/.cache/status-config-'));
  writeFileSync(path.join(directory, 'config.json'), JSON.stringify({ version: 1, runtimes }));
  const adapter = Object.assign(new FixtureAdapter(), { name: 'grok' });
  const createRuntimeAdapter = vi.fn(async () => adapter);
  const f = await fixture({ controlOptions: { userConfigDir: directory, createRuntimeAdapter } });
  cleanups.push(async () => {
    await f.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { ...f, adapter, createRuntimeAdapter };
}

it('lists registered, configured and ACP runtimes once, including disabled configuration', async () => {
  const f = await setup({
    claude: { enabled: false, binary: '/configured/claude', args: ['--verbose'] },
    codex: { binary: '/missing/codex', args: [] },
  });
  const statuses = await f.control.runtimeStatus(user);
  expect(statuses.map((s) => s.runtime).sort()).toEqual(
    [...new Set(['fixture', ...nativeRuntimes, ...Object.keys(acpProfiles)])].sort(),
  );
  expect(statuses.find((s) => s.runtime === 'claude')).toMatchObject({
    enabled: false,
    binary: '/configured/claude',
    args: ['--verbose'],
  });
  expect(statuses.find((s) => s.runtime === 'claude')?.capabilities).toBeUndefined();
  expect(statuses.find((s) => s.runtime === 'codex')).toMatchObject({
    enabled: true,
    installed: false,
    binary: '/missing/codex',
    args: [],
  });
  expect(statuses.find((s) => s.runtime === 'agy')).toMatchObject({
    enabled: true,
    installed: false,
  });
});
