import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { AppSettings } from '@pantheon/protocol';
import { fixture } from '../helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

async function setup() {
  const userConfigDir = mkdtempSync(path.join(os.tmpdir(), 'pantheon-app-settings-'));
  const f = await fixture({ controlOptions: { userConfigDir } });
  cleanups.push(async () => {
    await f.close();
    rmSync(userConfigDir, { recursive: true, force: true });
  });
  return f;
}

it('keeps delivery rules and quiet hours across reads, leaving the other kinds as they were', async () => {
  const f = await setup();
  f.call('app.settings.set', {
    attention_delivery: { question: 'brief', budget: 'never', merged: 'now' },
    quiet_hours: { from: '22:00', to: '07:30' },
  });
  const settings = f.call<AppSettings>('app.settings.set', {});
  expect(settings.attention_delivery).toMatchObject({
    question: 'brief',
    budget: 'never',
    merged: 'now',
    permission: 'now',
  });
  expect(settings.quiet_hours).toEqual({ from: '22:00', to: '07:30' });
});

it('reads and saves settings over a config whose delivery rules still name retired kinds', async () => {
  const userConfigDir = mkdtempSync(path.join(os.tmpdir(), 'pantheon-app-settings-'));
  writeFileSync(
    path.join(userConfigDir, 'config.json'),
    JSON.stringify({
      version: 1,
      attention_delivery: {
        agent_proposal: 'never',
        repeated_failure: 'brief',
        improvement: 'never',
        question: 'brief',
      },
    }),
  );
  const f = await fixture({ controlOptions: { userConfigDir } });
  cleanups.push(async () => {
    await f.close();
    rmSync(userConfigDir, { recursive: true, force: true });
  });
  const read = f.control.appSettings({ id: 'user', role: 'user' });
  expect(read.attention_delivery).not.toHaveProperty('agent_proposal');
  expect(read.attention_delivery).not.toHaveProperty('repeated_failure');
  expect(read.attention_delivery).not.toHaveProperty('improvement');
  expect(read.attention_delivery.question).toBe('brief');
  const saved = f.call<AppSettings>('app.settings.set', {
    session_recap: false,
    attention_delivery: { budget: 'never' },
  });
  expect(saved.session_recap).toBe(false);
  expect(saved.attention_delivery).toMatchObject({ question: 'brief', budget: 'never' });
  expect(saved.attention_delivery).not.toHaveProperty('agent_proposal');
});
