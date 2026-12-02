import { describe, it, expect } from 'vitest';
import { symlinkSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { command } from '@pantheon/protocol';
import { Store } from '@pantheon/store';
import type { Workspace, Project, Session, SessionTurn } from '@pantheon/domain';
import { fixture, user, eventually, registerWorkspace } from '../helpers.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Worktree sessions in a git project beside the fixture's plain-folder one; needs managed workspaces. */
async function sessions(f: Fixture) {
  const root = path.join(f.root, 'sessions');
  mkdirSync(root);
  const project = await f.call<Project>('project.open', {
    name: 'Worktree sessions',
    roots: [root],
  });
  const create = (input = 'Discuss') =>
    f.call<Promise<Session>>('session.create', {
      project_id: project.id,
      runtime: f.adapter.name,
      input,
    });
  return { project, create };
}

/** Provisions the session's worktree; the queued first turn starts only on a later tick. */
async function ready(f: Fixture, session: Session) {
  await f.control.tick();
  await eventually(
    () =>
      f.store.must<Workspace>('workspaces', session.workspace_id!).provisioning?.state === 'ready',
  );
}

async function conversation(f: Fixture) {
  const session = await (await sessions(f)).create();
  await ready(f, session);
  const turn = f.store
    .list<SessionTurn>('session_turns')
    .find((item) => item.session_id === session.id)!;
  return { session, turn };
}

describe('transactional control', () => {
  it('deduplicates 100 session create commands and rejects altered input', async () => {
    const f = await fixture({ managedWorkspaces: true });
    try {
      const { project } = await sessions(f);
      const c = command(user.id, 'session.create', {
        project_id: project.id,
        runtime: f.adapter.name,
        input: 'Discuss',
      });
      const receipts = await Promise.all(
        Array.from({ length: 100 }, async () => f.control.execute(user, c) as Session),
      );
      expect(new Set(receipts.map((r) => r.id)).size).toBe(1);
      expect(f.store.list('sessions')).toHaveLength(1);
      expect(() =>
        f.control.execute(user, { ...c, input: { ...c.input, input: 'Different' } }),
      ).toThrow(/different input/);
    } finally {
      await f.close();
    }
  });
  it('rolls back state, events, receipts and outbox together', async () => {
    let fail = false;
    const f = await fixture({
      failpoint: () => {
        if (fail) throw new Error('injected crash');
      },
      managedWorkspaces: true,
    });
    try {
      const { create } = await sessions(f);
      const before = f.store.cursor();
      fail = true;
      await expect(create()).rejects.toThrow('injected crash');
      expect(f.store.list('sessions')).toHaveLength(0);
      expect(f.store.pending()).toHaveLength(0);
      expect(f.store.cursor()).toBe(before);
      fail = false;
      expect((await create()).state).toBe('running');
    } finally {
      await f.close();
    }
  });
  it('rejects symlink scope escapes', async () => {
    const f = await fixture();
    try {
      const outside = path.join(f.root, 'outside');
      mkdirSync(outside);
      const link = path.join(f.projectRoot, 'escape');
      symlinkSync(outside, link);
      expect(() =>
        registerWorkspace(f.control, {
          project_id: f.project.id,
          kind: 'linked_worktree',
          source: link,
          base_ref: 'HEAD',
        }),
      ).toThrow(/outside project/);
    } finally {
      await f.close();
    }
  });
  it('denies a spoofed actor identity', async () => {
    const f = await fixture({ managedWorkspaces: true });
    try {
      const { project } = await sessions(f);
      const worker = {
        id: 'worker',
        role: 'planner' as const,
        project_id: f.project.id,
      };
      expect(() =>
        f.control.execute(
          worker,
          command(user.id, 'session.create', {
            project_id: project.id,
            runtime: f.adapter.name,
            input: 'Discuss',
          }),
        ),
      ).toThrow(/Actor/);
    } finally {
      await f.close();
    }
  });
  it('does not admit a project containing the control plane directory', async () => {
    const f = await fixture();
    try {
      expect(() => f.call('project.open', { name: 'too broad', roots: [f.root] })).toThrow(
        /control database/,
      );
    } finally {
      await f.close();
    }
  });
});
describe('execution and ownership', () => {
  it('supports a conversation over several turns', async () => {
    const f = await fixture({ managedWorkspaces: true });
    try {
      const { session: created, turn } = await conversation(f);
      await eventually(
        () => f.store.must<SessionTurn>('session_turns', turn.id).state === 'completed',
        () => f.control.tick(),
      );
      const session = f.store.must<Session>('sessions', created.id);
      const second = f.call<SessionTurn>(
        'session.send',
        { session_id: session.id, input: 'Continue' },
        session.revision,
      );
      await eventually(
        () => f.store.must<SessionTurn>('session_turns', second.id).state === 'completed',
        () => f.control.tick(),
      );
    } finally {
      await f.close();
    }
  });
});
describe('storage boundaries', () => {
  it('retains monotonic event history across database reopen', async () => {
    const f = await fixture();
    try {
      const events = f.store.events();
      const db = new Store(f.store.file);
      expect(db.events()).toEqual(events);
      db.close();
      expect(events.map((e) => e.sequence)).toEqual(
        [...events.map((e) => e.sequence)].sort((a, b) => a - b),
      );
    } finally {
      await f.close();
    }
  });
});
