import { expect, it, vi } from 'vitest';
import type { Session, Workspace } from '@pantheon/domain';
import type { TerminalSpawn } from '@pantheon/control';
import { fixture } from '../helpers.js';
import { FakePty } from '../fixtures/fake-pty.js';

async function terminalFixture() {
  const ptys: FakePty[] = [];
  const spawn = vi.fn<TerminalSpawn>(() => {
    const pty = new FakePty();
    ptys.push(pty);
    return pty;
  });
  const f = await fixture({ controlOptions: { terminalSpawn: spawn } });
  const open = async (session_id?: string) =>
    (
      await f.call<Promise<{ terminal_id: string }>>('terminal.open', {
        project_id: f.project.id,
        session_id,
        cols: 80,
        rows: 24,
      })
    ).terminal_id;
  const session = (workspaceFields: Partial<Workspace> = {}) => {
    const workspace = f.store.insert<Workspace>('workspaces', {
      id: 'terminal-workspace',
      revision: 1,
      project_id: f.project.id,
      path: f.root,
      kind: 'in_place',
      owner: 'none',
      ownership_epoch: 0,
      ...workspaceFields,
    });
    return f.store.insert<Session>('sessions', {
      id: 'terminal-session',
      revision: 1,
      project_id: f.project.id,
      workspace_id: workspace.id,
      runtime: f.adapter.name,
      state: 'open',
      turn_count: 0,
    });
  };
  return { ...f, ptys, spawn, open, session };
}

it('opens a login shell in the project or session workspace and forwards writes and sizes', async () => {
  const f = await terminalFixture();
  try {
    const terminal_id = await f.open();
    expect(f.spawn).toHaveBeenCalledWith(
      process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash'),
      ['-l'],
      {
        cwd: f.project.roots[0],
        cols: 80,
        rows: 24,
        name: 'xterm-256color',
        env: { ...process.env, TERM: 'xterm-256color' },
      },
    );
    f.call('terminal.write', { terminal_id, data: 'pwd\r' });
    f.call('terminal.resize', { terminal_id, cols: 100, rows: 30 });
    expect(f.ptys[0]!.write).toHaveBeenCalledWith('pwd\r');
    expect(f.ptys[0]!.resize).toHaveBeenCalledWith(100, 30);
    await f.open(f.session().id);
    expect(f.spawn.mock.calls[1]![2].cwd).toBe(f.root);
    f.call('terminal.close', { terminal_id });
    expect(f.ptys[0]!.kill).toHaveBeenCalledOnce();
    expect(() => f.call('terminal.write', { terminal_id, data: 'x' })).toThrow(/exited/);
  } finally {
    await f.close();
  }
});

it('kills every live terminal on daemon shutdown', async () => {
  const f = await terminalFixture();
  try {
    await f.open();
    await f.open();
    await f.control.shutdown();
    expect(f.ptys.every((pty) => pty.kill.mock.calls.length === 1)).toBe(true);
    await expect(f.open()).rejects.toMatchObject({ code: 'invalid_state' });
  } finally {
    await f.close();
  }
});

it('requires the user and null revisions and refuses a session from another project', async () => {
  const f = await terminalFixture();
  try {
    const terminal_id = await f.open();
    for (const [type, input] of [
      ['terminal.open', { project_id: f.project.id, cols: 80, rows: 24 }],
      ['terminal.write', { terminal_id, data: 'x' }],
      ['terminal.resize', { terminal_id, cols: 80, rows: 24 }],
      ['terminal.close', { terminal_id }],
    ] as const) {
      expect(() => f.call(type, input, 1)).toThrow(/revision/);
      expect(() => f.call(type, input, null, { id: 'planner', role: 'planner' })).toThrow(/user/);
    }
    expect(() =>
      f.control.terminalSubscribe({ id: 'planner', role: 'planner' }, terminal_id, () => {}),
    ).toThrow(/user/);
    const session = f.session();
    f.store.update('sessions', { ...session, project_id: 'another-project' }, session.revision);
    await expect(f.open(session.id)).rejects.toMatchObject({ code: 'permission_denied' });
    expect(f.spawn).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});
