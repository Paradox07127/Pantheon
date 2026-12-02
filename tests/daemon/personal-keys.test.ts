import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startDaemon } from '@pantheon/daemon';
import { FixtureAdapter } from '@pantheon/adapters';
import { command, type CommandType } from '@pantheon/protocol';
import { user } from '../helpers.js';

let root: string;
let daemon: Awaited<ReturnType<typeof startDaemon>>;

beforeAll(async () => {
  root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-personal-keys-'));
  mkdirSync(path.join(root, 'project'));
  daemon = await startDaemon({
    directory: path.join(root, 'state'),
    adapters: [new FixtureAdapter()],
  });
  await daemon.control.execute(
    user,
    command(user.id, 'project.open', { name: 'keys', roots: [path.join(root, 'project')] }),
  );
});
afterAll(async () => {
  await daemon.close();
  rmSync(root, { recursive: true, force: true });
});

const call = async (token: string, method: string, route: string, body?: unknown) => {
  const response = await fetch(daemon.url + route, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as any };
};
const send = (token: string, actor: string, type: CommandType, input: Record<string, unknown>) =>
  call(token, 'POST', '/v1/commands', command(actor, type, input));
const summary = (token: string) => call(token, 'GET', '/v1/projects.summary');

async function createKey(label: string) {
  const created = await send(daemon.token, user.id, 'personal.key.create', { label });
  expect(created.status).toBe(200);
  const receipt = created.body.receipt as { key_id: string; token_file: string };
  return { receipt, token: readFileSync(receipt.token_file, 'utf8') };
}

it('writes a new key to a file only the user can read, and its token reaches the summary', async () => {
  const { receipt, token } = await createKey('phone');
  expect(statSync(receipt.token_file).mode & 0o777).toBe(0o600);
  expect((await summary(token)).status).toBe(200);
});

it('keeps the token text out of the receipt and every stored receipt and event', async () => {
  const { receipt, token } = await createKey('laptop');
  expect(token.length).toBeGreaterThan(0);
  const stored = [
    ...daemon.store.db.prepare('SELECT receipt AS text FROM inbox').all(),
    ...daemon.store.db.prepare('SELECT payload AS text FROM events').all(),
    ...daemon.store.db.prepare('SELECT data AS text FROM personal_keys').all(),
  ] as { text: string }[];
  expect(stored.length).toBeGreaterThan(0);
  for (const { text } of stored) expect(text).not.toContain(token);
  expect(Object.keys(receipt).sort()).toEqual(['key_id', 'token_file']);
});

it('refuses a revoked key at once and removes its file', async () => {
  const { receipt, token } = await createKey('watch');
  expect((await summary(token)).status).toBe(200);
  const revoked = await send(daemon.token, user.id, 'personal.key.revoke', {
    key_id: receipt.key_id,
  });
  expect(revoked.status).toBe(200);
  const refused = await summary(token);
  expect(refused.status).toBe(403);
  expect(refused.body.error).toBe('permission_denied');
  expect(() => statSync(receipt.token_file)).toThrow();
  const listed = await call(daemon.token, 'GET', '/v1/personal.key.list');
  expect(listed.body).toContainEqual({
    id: receipt.key_id,
    label: 'watch',
    created_at: expect.any(Number),
    revoked_at: expect.any(Number),
  });
});

it('refuses to start when the key folder is a symlink', async () => {
  const directory = path.join(root, 'linked'),
    elsewhere = path.join(root, 'elsewhere');
  mkdirSync(directory);
  mkdirSync(elsewhere, { mode: 0o700 });
  symlinkSync(elsewhere, path.join(directory, 'personal-keys'));
  await expect(startDaemon({ directory, adapters: [new FixtureAdapter()] })).rejects.toThrow(
    path.join(directory, 'personal-keys'),
  );
});
