import { afterEach, expect, it, vi } from 'vitest';
import { fixture, user } from '../helpers.js';
import type { LocalCommand, LocalCommandResult } from '../../packages/control/src/local-command.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0)) await close();
});
const missing = { stdout: '', stderr: '', exit_code: null, missing: true };
const hosts = {
  'github.com': [
    {
      host: 'github.com',
      login: 'owner',
      active: true,
      state: 'success',
      scopes: 'repo, read:org, gist',
    },
  ],
};
async function setup(replies: Record<string, LocalCommandResult> = {}) {
  const run: LocalCommand = vi.fn(async (file) => replies[file] ?? missing);
  const f = await fixture({ controlOptions: { localCommand: run } });
  cleanups.push(() => f.close());
  return { ...f, run, replies };
}
const ok = (stdout: string): LocalCommandResult => ({ stdout, stderr: '', exit_code: 0 });

it('reads the accounts and scopes and caches for sixty seconds or until refresh', async () => {
  const f = await setup({
    gh: ok(JSON.stringify({ hosts })),
    hf: ok('user: researcher\norgs: lab'),
    wrangler: ok(
      'Getting User settings...\n👋 You are logged in with an OAuth Token, associated with the email dev@example.com!',
    ),
  });
  let now = Date.now();
  vi.spyOn(f.store, 'now').mockImplementation(() => now);
  const expected = {
    github: {
      state: 'signed_in',
      installed: true,
      signed_in: true,
      account: 'owner',
      host: 'github.com',
      scopes: ['repo', 'read:org', 'gist'],
    },
    huggingface: {
      state: 'signed_in',
      installed: true,
      signed_in: true,
      account: 'researcher',
    },
    cloudflare: {
      state: 'signed_in',
      installed: true,
      signed_in: true,
      account: 'dev@example.com',
    },
  };
  expect(await f.control.connectionsStatus(user)).toEqual(expected);
  f.replies.gh = ok(JSON.stringify({ hosts: {} }));
  expect(await f.control.connectionsStatus(user)).toEqual(expected);
  now += 60_000;
  expect((await f.control.connectionsStatus(user)).github.state).toBe('signed_out');
  f.replies.gh = ok(JSON.stringify({ hosts }));
  expect((await f.control.connectionsStatus(user, true)).github.state).toBe('signed_in');
});
