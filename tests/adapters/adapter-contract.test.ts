import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { FixtureAdapter, CodexAdapter, ClaudeAdapter } from '@pantheon/adapters';
import {
  NATIVE_ENV_ALLOWLIST,
  type AgentEvent,
  type SessionHandle,
  type SessionSpec,
  type UserTurn,
} from '@pantheon/domain';
import { eventually } from '../helpers.js';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

type Completed = Extract<AgentEvent, { kind: 'turn.completed' }>;

const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-contract-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
writeFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'commonjs' }));

const spec = (overrides: Partial<SessionSpec> = {}): SessionSpec => ({
  platform_session_id: 'session-1',
  project_id: 'project-1',
  runtime: 'fixture',
  device_id: 'local',
  role: 'writer',
  cwd: root,
  env_allowlist: NATIVE_ENV_ALLOWLIST,
  skills: [],
  mcp_servers: [],
  budget: { max_turns: 1, wall_time_ms: 10000 },
  ...overrides,
});
const turn = (turn_id: string, input = 'contract'): UserTurn => ({
  turn_id,
  input,
});
function recorder() {
  const events: AgentEvent[] = [];
  return {
    events,
    sink: (event: AgentEvent) => void events.push(event),
    completed: () => events.filter((e): e is Completed => e.kind === 'turn.completed'),
    text: () => events.map((e) => (e.kind === 'message.delta' ? e.text : '')).join(''),
  };
}

describe('fixture adapter contract', () => {
  it('ends a delivered turn with one completed event after its text and usage', async () => {
    const adapter = new FixtureAdapter(40),
      r = recorder();
    const handle = await adapter.start(spec(), r.sink);
    expect(await adapter.send(handle, turn('turn-1'))).toMatchObject({
      turn_id: 'turn-1',
      status: 'delivered',
    });
    await eventually(() => r.completed().length === 1);
    expect(r.events[0]?.kind).toBe('session.started');
    expect(r.events.filter((e) => e.kind === 'session.started')).toHaveLength(1);
    expect(r.events.at(-1)).toMatchObject({
      kind: 'turn.completed',
      turn_id: 'turn-1',
      status: 'completed',
    });
    expect(r.text()).toBe('fixture completed\n');
    expect(r.events.filter((e) => e.kind === 'usage.updated')).toEqual([
      expect.objectContaining({ cost_source: 'unknown' }),
    ]);
    expect(r.events.map((e) => e.provider_sequence)).toEqual(r.events.map((_, i) => i + 1));
    expect(new Set(r.events.map((e) => e.key)).size).toBe(r.events.length);
    expect(handle.native_session_id).not.toBe('');
    expect(r.events[0]).toMatchObject({ native_session_id: handle.native_session_id });
    expect(await adapter.close(handle, Date.now() + 10000)).toMatchObject({ stopped: true });
  });

  it('confirms a cancelled turn stopped with process evidence and ends it as interrupted', async () => {
    const adapter = new FixtureAdapter(5000),
      r = recorder();
    const handle = await adapter.start(spec(), r.sink);
    await adapter.send(handle, turn('turn-1'));
    await eventually(() => handle.process_identity !== undefined);
    const pid = handle.process_identity!.pid;
    expect((await adapter.inspect(handle)).state).toBe('running');
    const receipt = await adapter.cancel(handle, Date.now() + 10000);
    expect(receipt).toMatchObject({
      stopped: true,
      evidence: { method: 'process_group', live_count: 0 },
    });
    expect(receipt.evidence.members.map((m) => m.pid)).toContain(pid);
    expect(r.completed()).toEqual([
      expect.objectContaining({ turn_id: 'turn-1', status: 'interrupted' }),
    ]);
    const child = vi.mocked(spawn).mock.results.find((result) => result.value?.pid === pid)?.value;
    expect(child).toBeDefined();
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect((await adapter.inspect(handle)).state).not.toBe('running');
    await adapter.close(handle, Date.now() + 10000);
  });
});

// Answers the app-server requests the Codex adapter sends; the turn input selects the outcome.
const FAKE_APP_SERVER = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (m, done) => process.stdout.write(JSON.stringify(m) + '\n', done);
let turns = 0;
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  const threadId = m.params && m.params.threadId;
  if (m.method === 'initialize') send({ id: m.id, result: { userAgent: 'fake' } });
  else if (m.method === 'account/read') send({ id: m.id, result: { account: { type: 'chatgpt', planType: 'plus' } } });
  else if (m.method === 'config/read') send({ id: m.id, result: { config: { model_provider: 'openai' } } });
  else if (m.method === 'thread/start') send({ id: m.id, result: { thread: { id: 'thread-new' } } });
  else if (m.method === 'thread/resume') send({ id: m.id, result: { thread: { id: threadId } } });
  else if (m.method === 'thread/name/set') send({ id: m.id, result: {} });
  else if (m.method === 'turn/start') {
    const id = 'native-turn-' + ++turns, input = m.params.input[0].text;
    if (input === 'exit') return send({ id: m.id, result: { turn: { id } } }, () => process.exit(3));
    send({ id: m.id, result: { turn: { id } } });
    if (input === 'hang') return;
    send({ method: 'item/agentMessage/delta', params: { threadId, delta: 'hello ' } });
    send({ method: 'item/agentMessage/delta', params: { threadId, delta: 'world' } });
    const status = input === 'fail' ? 'failed' : 'completed';
    send({ method: 'turn/completed', params: { threadId, turn: { id, status } } });
  } else if (m.method === 'turn/interrupt') {
    send({ id: m.id, result: {} });
    const turn = { id: m.params.turnId, status: 'interrupted' };
    send({ method: 'turn/completed', params: { threadId, turn } });
  } else send({ id: m.id, error: { code: -32601, message: 'not in the fake' } });
});
`;
const fakeCodex = path.join(root, 'fake-codex');
writeFileSync(fakeCodex, `#!${process.execPath}\n${FAKE_APP_SERVER}`);
chmodSync(fakeCodex, 0o755);

describe('codex adapter against a fake app-server', () => {
  it('maps text deltas, usage and the native completion of a turn', async () => {
    const adapter = new CodexAdapter(fakeCodex),
      r = recorder();
    const handle = await adapter.start(spec({ runtime: 'codex' }), r.sink);
    try {
      expect(handle.native_session_id).toBe('thread-new');
      expect(await adapter.send(handle, turn('turn-1', 'hi'))).toMatchObject({
        status: 'delivered',
      });
      await eventually(() => r.completed().length === 1);
      expect(r.events[0]).toMatchObject({
        kind: 'auth.checked',
        channel: 'subscription',
        method: 'chatgpt',
      });
      expect(r.events[1]).toMatchObject({
        kind: 'session.started',
        native_session_id: 'thread-new',
      });
      expect(r.text()).toBe('hello world');
      expect(r.events.filter((e) => e.kind === 'message.delta').map((e) => e.native_type)).toEqual([
        'item/agentMessage/delta',
        'item/agentMessage/delta',
      ]);
      expect(r.events.filter((e) => e.kind === 'usage.updated')).toHaveLength(1);
      expect(r.completed()).toEqual([
        expect.objectContaining({ turn_id: 'turn-1', status: 'completed' }),
      ]);
    } finally {
      await adapter.close(handle, Date.now() + 10000);
    }
  });

  it('interrupts a running turn and confirms the app-server stopped', async () => {
    const adapter = new CodexAdapter(fakeCodex),
      r = recorder();
    const handle = await adapter.start(spec({ runtime: 'codex' }), r.sink);
    await adapter.send(handle, turn('turn-1', 'hang'));
    const receipt = await adapter.cancel(handle, Date.now() + 10000);
    expect(receipt).toMatchObject({
      stopped: true,
      evidence: { method: 'process_group', live_count: 0 },
    });
    expect(r.completed()).toEqual([
      expect.objectContaining({ turn_id: 'turn-1', status: 'interrupted' }),
    ]);
    await adapter.close(handle, Date.now() + 10000);
  });
});

describe('stop evidence and terminal event ordering', () => {
  it.each([new FixtureAdapter(), new CodexAdapter(), new ClaudeAdapter()])(
    '$name does not trust a foreign process identity and returns an unconfirmed close',
    async (adapter) => {
      const foreign: SessionHandle = {
        platform_session_id: 'foreign',
        native_session_id: 'foreign-native',
        adapter_version: 'unknown',
        device_id: 'local',
        process_identity: { pid: 12345 },
      };
      expect(await adapter.inspect(foreign)).toMatchObject({ state: 'unknown' });
      expect(
        (await adapter.inspect(foreign)).process_identity,
        'foreign identity is not observed evidence',
      ).toBeUndefined();
      const deadline = Date.now();
      expect(await adapter.close(foreign, deadline)).toMatchObject({
        stopped: false,
        deadline,
        evidence: { method: 'none' },
      });
    },
  );
});
