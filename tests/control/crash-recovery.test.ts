import { writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { Project, Session, SessionTurn, Workspace } from '@pantheon/domain';
import { awaitWorkspaceReady, eventually, gateFolder, insideSandbox } from '../helpers.js';
import { crashBench, type BenchDaemon } from './crash-harness.js';
import { git } from './workbench-fixture.js';

const session = (daemon: BenchDaemon, id: string) => daemon.store.must<Session>('sessions', id);
const turns = (daemon: BenchDaemon, sessionId: string) =>
  daemon.store.list<SessionTurn>('session_turns').filter((turn) => turn.session_id === sessionId);
const payloads = (daemon: BenchDaemon, sessionId: string, kind: string) =>
  daemon.store
    .events(0, undefined, 10000)
    .filter((event) => event.aggregate_id === sessionId && event.kind === kind)
    .map((event) => event.payload);

/** Waits until the session is open with no queued or running turn, its worktree ready. */
async function settle(daemon: BenchDaemon, sessionId: string) {
  await awaitWorkspaceReady(daemon.control, session(daemon, sessionId).workspace_id!);
  await eventually(
    () =>
      session(daemon, sessionId).state === 'open' &&
      turns(daemon, sessionId).every((turn) => !['queued', 'running'].includes(turn.state)),
    () => daemon.control.tick(),
  );
}

function commit(repository: string, name: string, contents: string) {
  writeFileSync(path.join(repository, name), contents);
  git(repository, 'add', '--', name);
  git(repository, 'commit', '--quiet', '-m', `Update ${name}`);
  return git(repository, 'rev-parse', 'HEAD');
}

/**
 * Counts the connections gates make; a gate's sandbox can reach loopback but no lasting file.
 * On Linux its loopback is its own, so it connects to a socket in a folder it can read.
 */
async function gateCounter() {
  let count = 0;
  const server = createServer((socket) => {
    count++;
    socket.resume();
  });
  const gate = gateFolder(os.tmpdir());
  if (process.platform === 'linux') server.listen(path.join(gate.dir, 'count.sock'));
  else server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address() as string | { port: number };
  const target =
    typeof address === 'string' ? JSON.stringify(address) : `${address.port}, '127.0.0.1'`;
  return {
    argv: gate.argv(`require('node:net').connect(${target}, function () { this.end(); })`),
    get count() {
      return count;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

it.skipIf(insideSandbox)(
  'completes a merge whose daemon was killed after the fast-forward, recording the range once without gating again',
  async () => {
    const bench = crashBench();
    const counter = await gateCounter();
    try {
      const setup = bench.start();
      const project = await setup.call<Project>('project.open', {
        name: 'Crash project',
        roots: [bench.source],
      });
      await setup.call(
        'project.gate.set',
        {
          project_id: project.id,
          root: bench.source,
          commands: [{ name: 'Counts its runs', argv: counter.argv }],
        },
        project.revision,
      );
      const created = await setup.call<Session>('session.create', {
        project_id: project.id,
        runtime: 'fixture',
        input: 'Add two files',
      });
      await settle(setup, created.id);
      const workspace = setup.store.must<Workspace>('workspaces', created.workspace_id!);
      const sourceHead = git(bench.source, 'rev-parse', 'HEAD');
      commit(workspace.path, 'first.txt', 'first\n');
      const head = commit(workspace.path, 'second.txt', 'second\n');
      await setup.stop();

      await bench.crash({
        failpoint: 'after_fast_forward_before_receipt',
        commands: [
          { type: 'session.merge', input: { session_id: created.id }, revision_of: created.id },
        ],
      });
      expect(git(bench.source, 'rev-parse', 'main')).toBe(head);
      expect(counter.count).toBe(1);

      const after = await bench.restart();
      expect(session(after, created.id).outcome).toBeUndefined();
      await eventually(
        () => after.store.must<Workspace>('workspaces', workspace.id).removed_at !== undefined,
        () => after.control.tick(),
        10000,
      );
      expect(session(after, created.id)).toMatchObject({ state: 'closed', outcome: 'merged' });
      expect(git(bench.source, 'rev-parse', 'main')).toBe(head);
      expect(payloads(after, created.id, 'session.merged')).toEqual([
        {
          branch: 'main',
          source: workspace.source,
          from_sha: sourceHead,
          to_sha: head,
          head_sha: head,
          files: 2,
          additions: 2,
          deletions: 0,
        },
      ]);
      expect(counter.count).toBe(1);
    } finally {
      await counter.close();
    }
  },
  60000,
);
