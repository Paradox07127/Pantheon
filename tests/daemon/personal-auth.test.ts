import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startDaemon } from '@pantheon/daemon';
import { FixtureAdapter } from '@pantheon/adapters';
import { command } from '@pantheon/protocol';
import type { Project } from '@pantheon/domain';
import { user } from '../helpers.js';

const TOKEN = 'personal-secret';
const personal = { id: 'personal:k1', role: 'personal' } as const;

let root: string;
let daemon: Awaited<ReturnType<typeof startDaemon>>;
let project: Project;
const diagnostics: unknown[] = [];

beforeAll(async () => {
  root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-personal-'));
  mkdirSync(path.join(root, 'project'));
  daemon = await startDaemon({
    directory: path.join(root, 'state'),
    adapters: [new FixtureAdapter()],
  });
  daemon.control.on('diagnostic', (error) => diagnostics.push(error));
  project = (await daemon.control.execute(
    user,
    command(user.id, 'project.open', { name: 'personal', roots: [path.join(root, 'project')] }),
  )) as Project;
  daemon.auth.add(TOKEN, personal);
});
afterAll(async () => {
  await daemon.close();
  rmSync(root, { recursive: true, force: true });
});

const request = (method: string, route: string, body?: unknown) =>
  fetch(daemon.url + route.replace('{project}', project.id), {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

it('accepts project.seen and refuses commands off its list from a personal principal', async () => {
  const seen = await request(
    'POST',
    '/v1/commands',
    command(personal.id, 'project.seen', { project_id: project.id }),
  );
  expect(seen.status).toBe(200);
  for (const type of ['project.open', 'session.send'] as const) {
    const refused = await request('POST', '/v1/commands', command(personal.id, type, {}));
    expect(refused.status).toBe(403);
  }
});
