import { expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDaemon } from '@pantheon/daemon';
import { command } from '@pantheon/protocol';
import type { Project, Session, SessionTurn } from '@pantheon/domain';
import { user } from '../helpers.js';

it('serves the trace queries over HTTP and keeps the trace cache in the data directory', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'trace-queries-')),
    work = path.join(root, 'project'),
    state = path.join(root, 'state');
  mkdirSync(work);
  const daemon = await startDaemon({
    directory: state,
    adapters: [],
    intervalMs: 60000,
    protectionPaths: {
      dataDir: state,
      desktopUserDataDir: path.join(root, 'desktop'),
      backupDir: path.join(root, 'backups'),
      home: path.join(root, 'home'),
      codexHome: path.join(root, 'codex'),
    },
  });
  try {
    const project = (await daemon.control.execute(
      user,
      command(user.id, 'project.open', { name: 'Trace project', roots: [work] }),
    )) as Project;
    const session = daemon.store.insert<Session>('sessions', {
      id: 'trace-session',
      revision: 1,
      project_id: project.id,
      runtime: 'fixture',
      title: 'Trace session',
      state: 'open',
      turn_count: 0,
    });
    const turn = daemon.store.insert<SessionTurn>('session_turns', {
      id: 'trace-turn',
      revision: 1,
      project_id: project.id,
      session_id: session.id,
      input: 'Check the project',
      kind: 'send',
      delivery: 'delivered',
      state: 'running',
    });
    daemon.store.event('turn.running', turn, project.id, {});
    const headers = { Authorization: `Bearer ${daemon.token}` };
    const get = async (method: string, params: Record<string, string>) => {
      const url = new URL(`/v1/${method}`, daemon.url);
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
      const response = await fetch(url, { headers });
      return { status: response.status, body: await response.json() };
    };

    expect(await get('project.overlap', { project_id: project.id })).toMatchObject({
      status: 200,
      body: { pairs: [] },
    });
    expect(await get('session.thread', { session_id: session.id })).toMatchObject({
      status: 200,
      body: { entries: [] },
    });
    expect(
      await get('project.usage.daily', { project_id: project.id, days: '1', timezone: 'UTC' }),
    ).toMatchObject({ status: 200, body: { days: [{ roles: expect.any(Array) }] } });
    const trace = await get('project.trace', { project_id: project.id, bucket_ms: '3600000' });
    expect(trace.status).toBe(200);
    expect(trace.body).toMatchObject({
      epoch: expect.any(String),
      indexing: { done_files: 0, total_files: 0 },
      lanes: [{ lane: { key: session.id, title: 'Trace session' } }],
    });
    const lane = await get('session.trace', { project_id: project.id, lane_key: session.id });
    expect(lane.status).toBe(200);
    expect(lane.body.spans.map((span: { id: string }) => span.id)).toEqual([turn.id]);
    const time = await get('trace.time', { project_id: project.id, lane_key: session.id });
    expect(time.status).toBe(200);
    expect(time.body).toMatchObject({
      live: true,
      wall_ms: expect.any(Number),
      work_ms: 0,
    });
    const stats = await get('project.trace.stats', {
      project_id: project.id,
      since: String(daemon.store.now() - 1000),
      until: String(daemon.store.now() + 1000),
    });
    expect(stats).toEqual({ status: 200, body: { failed_tool_calls: 0 } });
    const allTime = await get('trace.time', { project_id: project.id });
    expect(allTime.body.by_lane[session.id]).toMatchObject({ turns: 1 });
    const heatmap = await get('project.heatmap', { project_id: project.id, days: '7' });
    expect(heatmap.status).toBe(200);
    expect(heatmap.body.days).toHaveLength(7);
    expect(existsSync(path.join(state, 'trace-cache.sqlite'))).toBe(true);
    daemon.store.event('agent.tool.started', session, project.id, {
      turn_id: turn.id,
      tool_call_id: 'edit-file',
      name: 'Edit',
      input: { file_path: 'main.ts', old_string: 'before\n', new_string: 'after\n' },
    });
    const step = await get('session.step_diff', {
      session_id: session.id,
      turn_id: turn.id,
      span_id: 'edit-file',
    });
    expect(step.status).toBe(200);
    expect(step.body.files).toEqual([
      { path: 'main.ts', patch: expect.stringContaining('-before\n+after'), truncated: false },
    ]);
    expect(
      (await get('session.step_diff', { session_id: session.id, turn_id: turn.id })).status,
    ).toBe(400);
    const collab = await get('project.collab', {
      project_id: project.id,
      since: '0',
      until: String(daemon.store.now()),
    });
    expect(collab).toEqual({
      status: 200,
      body: { subagents: [], model_changes: [] },
    });
    expect(
      (await get('project.collab', { project_id: project.id, since: '2', until: '1' })).status,
    ).toBe(400);
  } finally {
    await daemon.close();
    rmSync(root, { recursive: true, force: true });
  }
});
