import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { FixtureAdapter } from '@pantheon/adapters';
import type {
  AgentEventSink,
  Session,
  SessionHandle,
  SessionSpec,
  SessionTurn,
} from '@pantheon/domain';
import { awaitWorkspaceReady, eventually, fixture, user } from '../helpers.js';
import { git } from './workbench-fixture.js';

const backendKey = 'sk-relay-secret-for-backend-tests';
const keyVariable = 'PANTHEON_TEST_BACKEND_KEY';

const userConfig = {
  version: 1,
  backends: [
    {
      id: 'relay',
      protocol: 'anthropic',
      base_url: 'https://relay.example.invalid/anthropic',
      key: { env: keyVariable },
    },
    {
      id: 'second-relay',
      protocol: 'anthropic',
      base_url: 'https://second.example.invalid/anthropic',
      key: { env: keyVariable },
    },
    {
      id: 'gemini-relay',
      protocol: 'gemini',
      base_url: 'https://gemini.example.invalid',
      key: { env: keyVariable },
    },
    {
      id: 'keychain-relay',
      protocol: 'openai-responses',
      base_url: 'https://keychain.example.invalid/v1',
      key: { keychain: 'pantheon-test-relay' },
      models: ['fixture-a', 'fixture-b'],
    },
  ],
  model_families: { 'fixture-': 'fixture' },
};

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.unstubAllEnvs();
});

/** Records the spec of every native start and resume. */
class RecordingAdapter extends FixtureAdapter {
  launches: { kind: 'start' | 'resume'; spec: SessionSpec }[] = [];
  override async start(spec: SessionSpec, emit: AgentEventSink): Promise<SessionHandle> {
    this.launches.push({ kind: 'start', spec });
    return super.resume(spec, randomUUID(), emit);
  }
  override async resume(
    spec: SessionSpec,
    nativeSessionId: string,
    emit: AgentEventSink,
  ): Promise<SessionHandle> {
    this.launches.push({ kind: 'resume', spec });
    return super.resume(spec, nativeSessionId, emit);
  }
}

async function setup(delay = 40) {
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'pantheon-user-config-'));
  writeFileSync(path.join(configDir, 'config.json'), JSON.stringify(userConfig));
  const adapter = new RecordingAdapter(delay);
  const f = await fixture({
    adapter,
    managedWorkspaces: true,
    controlOptions: { userConfigDir: configDir, readProcess: () => undefined },
  });
  cleanup.push(async () => {
    await f.close();
    rmSync(configDir, { recursive: true, force: true });
  });
  git(f.projectRoot, 'init', '--quiet', '--initial-branch=main');
  writeFileSync(path.join(f.projectRoot, 'README.md'), 'fixture\n');
  git(f.projectRoot, 'add', '.');
  git(f.projectRoot, 'commit', '--quiet', '-m', 'Initial files');
  const create = (input: Record<string, unknown>) =>
    f.call<Promise<Session>>('session.create', {
      project_id: f.project.id,
      input: 'Work through the backend',
      ...input,
    });
  const turns = (session: Session) =>
    f.store.list<SessionTurn>('session_turns').filter((turn) => turn.session_id === session.id);
  const settled = async (session: Session, state: SessionTurn['state'] = 'completed') => {
    await awaitWorkspaceReady(f.control, session.workspace_id!);
    await eventually(
      () => turns(session).at(-1)!.state === state,
      () => f.control.tick(),
    );
  };
  const live = (session: Session) =>
    [...f.control.handles.values()].some((handle) => handle.platform_session_id === session.id);
  const revision = (session: Session) => f.store.must<Session>('sessions', session.id).revision;
  return { f, adapter, configDir, create, turns, settled, live, revision };
}

it('starts a session on the chosen backend and keeps its key out of the database', async () => {
  vi.stubEnv(keyVariable, backendKey);
  const { f, adapter, create, settled } = await setup();
  const session = await create({ runtime: 'fixture', backend: 'relay' });
  expect(session.backend_id).toBe('relay');
  await settled(session);
  expect(adapter.launches).toHaveLength(1);
  expect(adapter.launches[0]!.spec.backend).toEqual({
    id: 'relay',
    protocol: 'anthropic',
    base_url: 'https://relay.example.invalid/anthropic',
    api_key: backendKey,
  });
  const tables = f.store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as { name: string }[];
  expect(tables.map((table) => table.name)).toContain('events');
  for (const { name } of tables)
    for (const row of f.store.db.prepare(`SELECT * FROM "${name}"`).all())
      expect(JSON.stringify(row)).not.toContain(backendKey);
});

it('lists the configured backends with the runtimes that can send to each, never the key', async () => {
  vi.stubEnv(keyVariable, backendKey);
  const { f } = await setup();
  const listed = f.control.backendList(user);
  expect(listed).toEqual([
    {
      id: 'relay',
      protocol: 'anthropic',
      base_url: 'https://relay.example.invalid/anthropic',
      models: [],
      runtimes: ['fixture'],
      key: { env: keyVariable },
      key_present: true,
    },
    {
      id: 'second-relay',
      protocol: 'anthropic',
      base_url: 'https://second.example.invalid/anthropic',
      models: [],
      runtimes: ['fixture'],
      key: { env: keyVariable },
      key_present: true,
    },
    {
      id: 'gemini-relay',
      protocol: 'gemini',
      base_url: 'https://gemini.example.invalid',
      models: [],
      runtimes: [],
      key: { env: keyVariable },
      key_present: true,
    },
    {
      id: 'keychain-relay',
      protocol: 'openai-responses',
      base_url: 'https://keychain.example.invalid/v1',
      models: ['fixture-a', 'fixture-b'],
      runtimes: ['fixture'],
      key: { keychain: 'pantheon-test-relay' },
    },
  ]);
  expect(JSON.stringify(listed)).not.toContain(backendKey);
  vi.stubEnv(keyVariable, undefined);
  expect(f.control.backendList(user).map((backend) => backend.key_present)).toEqual([
    false,
    false,
    false,
    undefined,
  ]);
});

it('switches the backend between turns and resumes the native session on it', async () => {
  vi.stubEnv(keyVariable, backendKey);
  const { f, adapter, create, settled, live, revision } = await setup();
  const session = await create({ runtime: 'fixture', backend: 'relay' });
  await settled(session);
  expect(live(session)).toBe(true);
  const changed = f.call<Session>(
    'session.setBackend',
    { session_id: session.id, backend: 'second-relay', model: 'fixture-next' },
    revision(session),
  );
  expect(changed).toMatchObject({ backend_id: 'second-relay', requested_model: 'fixture-next' });
  expect(f.store.must<Session>('sessions', session.id)).not.toHaveProperty('reported_model');
  expect(
    f.store
      .events(0, undefined, 10000)
      .filter((event) => event.kind === 'session.backend_changed')
      .map((event) => event.payload),
  ).toEqual([{ backend: 'second-relay', model: 'fixture-next' }]);
  await eventually(
    () => !live(session),
    () => f.control.tick(),
  );
  const send = () =>
    f.call('session.send', { session_id: session.id, input: 'Continue' }, revision(session));
  send();
  await settled(session);
  expect(adapter.launches.map((launch) => launch.kind)).toEqual(['start', 'resume']);
  expect(adapter.launches[1]!.spec).toMatchObject({
    model: 'fixture-next',
    backend: { id: 'second-relay', api_key: backendKey },
  });
  const cleared = f.call<Session>(
    'session.setBackend',
    { session_id: session.id, backend: null },
    revision(session),
  );
  expect(cleared).not.toHaveProperty('backend_id');
  await eventually(
    () => !live(session),
    () => f.control.tick(),
  );
  send();
  await settled(session);
  expect(adapter.launches.map((launch) => launch.kind)).toEqual(['start', 'resume', 'resume']);
  expect(adapter.launches[2]!.spec).not.toHaveProperty('backend');
});
