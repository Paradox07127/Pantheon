import { it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDaemon } from '@pantheon/daemon';
import { FixtureAdapter } from '@pantheon/adapters';
import { command } from '@pantheon/protocol';
import { user } from '../helpers.js';
import type { Project, Session } from '@pantheon/domain';

async function eventFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-event-reads-'));
  const daemon = await startDaemon({
    directory: path.join(root, 'state'),
    adapters: [new FixtureAdapter()],
  });
  const headers = { Authorization: `Bearer ${daemon.token}` };
  const open = async (name: string) => {
    mkdirSync(path.join(root, name));
    return (await daemon.control.execute(
      user,
      command(user.id, 'project.open', { name, roots: [path.join(root, name)] }),
    )) as Project;
  };
  const reader = (project: Project, id: string) =>
    daemon.auth.issueSession(
      daemon.store.insert<Session>('sessions', {
        id,
        revision: 1,
        project_id: project.id,
        runtime: 'fixture',
        state: 'open',
        turn_count: 0,
        project_setup: true,
      }),
      'planner',
    );
  const get = async (route: string, init: RequestInit = { headers }) => {
    const response = await fetch(daemon.url + route, init);
    return { status: response.status, body: (await response.json()) as any };
  };
  return {
    daemon,
    open,
    reader,
    get,
    async close() {
      await daemon.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

it('refuses the events of another project or of every project to a session credential', async () => {
  const f = await eventFixture();
  try {
    const mine = await f.open('mine'),
      other = await f.open('other');
    const headers = { Authorization: `Bearer ${f.reader(mine, 'event-reader')}` };
    const denied = await f.get('/v1/events?after=0&project_id=' + other.id, { headers });
    expect(denied).toEqual({
      status: 403,
      body: {
        error: 'permission_denied',
        message: 'Project principal required',
      },
    });
    expect(await f.get('/v1/events?after=0', { headers })).toEqual({
      status: 403,
      body: {
        error: 'permission_denied',
        message: 'Project scope required',
      },
    });
    const own = await f.get('/v1/events?after=0&project_id=' + mine.id, { headers });
    expect(own.status).toBe(200);
    expect(own.body.events.every((e: any) => e.project_id === mine.id)).toBe(true);
  } finally {
    await f.close();
  }
});
