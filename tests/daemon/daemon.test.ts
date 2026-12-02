import { it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDaemon } from '@pantheon/daemon';
import { FixtureAdapter } from '@pantheon/adapters';
import { command, type CommandType } from '@pantheon/protocol';
import { user } from '../helpers.js';
import type { Project, Session } from '@pantheon/domain';

async function serverFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-http-'));
  mkdirSync(path.join(root, 'project'));
  const daemon = await startDaemon({
    directory: path.join(root, 'state'),
    adapters: [new FixtureAdapter()],
  });
  const headers = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };
  return {
    root,
    daemon,
    headers,
    async close() {
      await daemon.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
it('authenticates HTTP commands, rejects browser origins and does not accept actor impersonation', async () => {
  const f = await serverFixture();
  try {
    expect((await fetch(f.daemon.url + '/v1/board')).status).toBe(403);
    expect(
      (
        await fetch(f.daemon.url + '/v1/board', {
          headers: { ...f.headers, Origin: 'https://untrusted.example' },
        })
      ).status,
    ).toBe(403);
    const c = command(user.id, 'project.open', {
      name: 'http',
      roots: [path.join(f.root, 'project')],
    });
    const result = await fetch(f.daemon.url + '/v1/commands', {
      method: 'POST',
      headers: f.headers,
      body: JSON.stringify(c),
    });
    expect(result.status).toBe(200);
    expect(
      (
        await fetch(f.daemon.url + '/v1/commands', {
          method: 'POST',
          headers: f.headers,
          body: JSON.stringify({ ...c, actor: 'spoof' }),
        })
      ).status,
    ).toBe(403);
    expect(statSync(path.join(f.root, 'state/user.token')).mode & 0o777).toBe(0o600);
  } finally {
    await f.close();
  }
});
it('serves the working diff and local Git commands over HTTP', async () => {
  const f = await serverFixture();
  const root = path.join(f.root, 'project');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  const post = async (type: CommandType, input: Record<string, unknown>) => {
    const response = await fetch(f.daemon.url + '/v1/commands', {
      method: 'POST',
      headers: f.headers,
      body: JSON.stringify(command(user.id, type, input)),
    });
    expect(response.status).toBe(200);
    return (await response.json()).receipt;
  };
  try {
    git('init', '--quiet', '--initial-branch=main');
    git('config', 'user.name', 'Repository Owner');
    git('config', 'user.email', 'owner@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    git('commit', '--allow-empty', '-qm', 'Initial commit');
    const { id: project_id } = await post('project.open', { name: 'Local Git', roots: [root] });
    writeFileSync(path.join(root, 'notes'), 'draft\n');
    const response = await fetch(f.daemon.url + '/v1/repo.working_diff?project_id=' + project_id, {
      headers: f.headers,
    });
    expect(response.status).toBe(200);
    const { patch } = await response.json();
    expect(patch).toContain('+draft');
    const discarded = await post('repo.discard_patch', { project_id, patch });
    await post('repo.discard_undo', { project_id, undo_id: discarded.undo_id });
    const file = await post('repo.discard', { project_id, paths: ['notes'] });
    await post('repo.discard_undo', { project_id, undo_id: file.undo_id });
    const { sha } = await post('repo.commit', { project_id, paths: ['notes'], message: 'Notes' });
    const remote = path.join(f.root, 'origin.git');
    git('init', '--bare', '--quiet', remote);
    git('remote', 'add', 'origin', remote);
    await post('repo.push', { project_id });
    expect(git('--git-dir', remote, 'rev-parse', 'refs/heads/main').toString().trim()).toBe(sha);
  } finally {
    await f.close();
  }
});

it('rejects a second daemon for the same data directory', async () => {
  const f = await serverFixture();
  try {
    await expect(
      startDaemon({ directory: path.join(f.root, 'state'), adapters: [] }),
    ).rejects.toThrow(/active daemon/);
  } finally {
    await f.close();
  }
});
it('keeps a session credential in its project and drops it when revoked', async () => {
  const f = await serverFixture();
  try {
    const p = (await f.daemon.control.execute(
      user,
      command(user.id, 'project.open', {
        name: 'http',
        roots: [path.join(f.root, 'project')],
      }),
    )) as Project;
    const session = f.daemon.store.insert<Session>('sessions', {
      id: 'board-reader',
      revision: 1,
      project_id: p.id,
      runtime: 'fixture',
      state: 'open',
      turn_count: 0,
      project_setup: true,
    });
    const headers = { Authorization: `Bearer ${f.daemon.auth.issueSession(session, 'planner')}` };
    expect((await fetch(f.daemon.url + '/v1/board', { headers })).status).toBe(403);
    expect((await fetch(f.daemon.url + '/v1/board?project_id=' + p.id, { headers })).status).toBe(
      200,
    );
    f.daemon.auth.revokeSession(session.id);
    expect((await fetch(f.daemon.url + '/v1/board?project_id=' + p.id, { headers })).status).toBe(
      403,
    );
  } finally {
    await f.close();
  }
});
it('streams durable events after authentication and replays from a cursor', async () => {
  const f = await serverFixture();
  try {
    const ws = new WebSocket(f.daemon.url.replace('http:', 'ws:') + '/v1/events/ws');
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    const incoming: unknown[] = [];
    ws.addEventListener('message', (e) => incoming.push(JSON.parse(String(e.data))));
    ws.send(JSON.stringify({ token: f.daemon.token, cursor: 0 }));
    await f.daemon.control.execute(
      user,
      command(user.id, 'project.open', {
        name: 'ws',
        roots: [path.join(f.root, 'project')],
      }),
    );
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No event')), 3000);
      const check = setInterval(() => {
        if (incoming.some((x: any) => x.type === 'event')) {
          clearTimeout(timer);
          clearInterval(check);
          resolve();
        }
      }, 10);
    });
    ws.close();
    const events = (
      (await (
        await fetch(f.daemon.url + '/v1/events?after=0', { headers: f.headers })
      ).json()) as any
    ).events;
    expect(events.length).toBe(1);
    const next = (await (
      await fetch(f.daemon.url + '/v1/events?after=' + events[0].sequence, { headers: f.headers })
    ).json()) as any;
    expect(next.events).toEqual([]);
    expect(f.daemon.store.list('projects')).toHaveLength(1);
  } finally {
    await f.close();
  }
});
