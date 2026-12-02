import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { CodexAdapter } from '@pantheon/adapters';
import { NATIVE_ENV_ALLOWLIST, type AgentEvent, type SessionSpec } from '@pantheon/domain';

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));

const spec: SessionSpec = {
  platform_session_id: 'interrupt-session',
  project_id: 'interrupt-project',
  runtime: 'codex',
  device_id: 'local',
  role: 'writer',
  cwd: process.cwd(),
  env_allowlist: NATIVE_ENV_ALLOWLIST,
  skills: [],
  mcp_servers: [],
  budget: { max_turns: 1, wall_time_ms: 10000 },
};

type Request = { id: number; method: string; params: Record<string, unknown> };
type Terminal = { itemId: string; processId: string; command: string; cwd: string };

/** Starts a session on a fake app-server that ends a turn only when it is interrupted; its background terminals list one per page. */
async function startCodex(terminals: Terminal[] = []) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  const requests: Request[] = [];
  const write = (value: unknown) => child.stdout.write(JSON.stringify(value) + '\n');
  let started = 0;
  child.stdin.on('data', (data) => {
    for (const line of String(data).split('\n').filter(Boolean)) {
      const request = JSON.parse(line) as Request;
      requests.push(request);
      if (request.method === 'initialize') write({ id: request.id, result: {} });
      if (request.method === 'account/read')
        write({ id: request.id, result: { account: { type: 'chatgpt', planType: 'plus' } } });
      if (request.method === 'config/read')
        write({ id: request.id, result: { config: { model_provider: 'openai' } } });
      if (request.method === 'thread/name/set') write({ id: request.id, result: {} });
      if (request.method === 'thread/start')
        write({ id: request.id, result: { thread: { id: 'interrupt-thread' } } });
      if (request.method === 'turn/start')
        write({ id: request.id, result: { turn: { id: `native-turn-${++started}` } } });
      if (request.method === 'thread/backgroundTerminals/list') {
        const index = Number(request.params.cursor ?? 0);
        write({
          id: request.id,
          result: {
            data: terminals.slice(index, index + 1),
            nextCursor: index + 1 < terminals.length ? String(index + 1) : null,
          },
        });
      }
      if (request.method === 'thread/backgroundTerminals/terminate')
        write({ id: request.id, result: { terminated: true } });
      if (request.method === 'turn/interrupt')
        // A real app-server answers over a pipe, after the adapter has handled what it read before.
        setImmediate(() => {
          write({ id: request.id, result: {} });
          write({
            method: 'turn/completed',
            params: {
              threadId: 'interrupt-thread',
              turn: { id: request.params.turnId, status: 'interrupted' },
            },
          });
        });
    }
  });
  const events: AgentEvent[] = [];
  const adapter = new CodexAdapter('fake-codex');
  const handle = await adapter.start(spec, (event) => events.push(event));
  const stop = async () => {
    child.emit('close', 0, null);
    await adapter.close(handle, Date.now() + 1000);
  };
  const interrupts = () => requests.filter((request) => request.method === 'turn/interrupt');
  const turnStarts = () => requests.filter((request) => request.method === 'turn/start');
  const completions = () => events.filter((event) => event.kind === 'turn.completed');
  /** Announces a command item the given native turn started. */
  const startCommand = (turnId: string, itemId: string) =>
    write({
      method: 'item/started',
      params: {
        threadId: 'interrupt-thread',
        turnId,
        item: { type: 'commandExecution', id: itemId, command: 'tail -f log', cwd: spec.cwd },
      },
    });
  const terminalRequests = () =>
    requests
      .filter((request) => request.method.startsWith('thread/backgroundTerminals/'))
      .map((request) => ({ method: request.method, params: request.params }));
  return {
    adapter,
    handle,
    stop,
    interrupts,
    turnStarts,
    completions,
    child,
    write,
    events,
    requests,
    startCommand,
    terminalRequests,
  };
}

const terminal = (itemId: string, processId: string): Terminal => ({
  itemId,
  processId,
  command: 'tail -f log',
  cwd: spec.cwd,
});

describe('Codex interrupt', () => {
  it('interrupts the native turn and keeps the app-server for the next send', async () => {
    const codex = await startCodex();
    try {
      await codex.adapter.send(codex.handle, {
        turn_id: 'interrupted-turn',
        input: 'Work',
      });
      expect(await codex.adapter.interrupt!(codex.handle)).toEqual({ ok: true });
      expect(codex.interrupts().map((request) => request.params)).toEqual([
        { threadId: 'interrupt-thread', turnId: 'native-turn-1' },
      ]);
      await vi.waitFor(() => expect(codex.completions()).toHaveLength(1));
      expect(codex.completions()[0]).toMatchObject({
        turn_id: 'interrupted-turn',
        status: 'interrupted',
      });
      expect((await codex.adapter.inspect(codex.handle)).state).toBe('idle');
      expect(codex.child.stdin.writableEnded).toBe(false);
      expect(
        await codex.adapter.send(codex.handle, {
          turn_id: 'next-turn',
          input: 'Continue',
        }),
      ).toEqual({ turn_id: 'next-turn', status: 'delivered' });
      expect(codex.turnStarts()).toHaveLength(2);
      expect(spawn).toHaveBeenCalledOnce();
    } finally {
      await codex.stop();
    }
  });

  it("stops the interrupted turn's commands and leaves an earlier turn's running", async () => {
    const codex = await startCodex([
      terminal('call-earlier', '1001'),
      terminal('call-current', '1002'),
    ]);
    try {
      await codex.adapter.send(codex.handle, { turn_id: 'earlier-turn', input: 'Serve' });
      codex.startCommand('native-turn-1', 'call-earlier');
      codex.write({
        method: 'turn/completed',
        params: {
          threadId: 'interrupt-thread',
          turn: { id: 'native-turn-1', status: 'completed' },
        },
      });
      await vi.waitFor(() => expect(codex.completions()).toHaveLength(1));
      await codex.adapter.send(codex.handle, { turn_id: 'current-turn', input: 'Watch' });
      codex.startCommand('native-turn-2', 'call-current');
      await vi.waitFor(() =>
        expect(codex.events).toContainEqual(
          expect.objectContaining({ kind: 'tool.started', tool_call_id: 'call-current' }),
        ),
      );
      expect(await codex.adapter.interrupt!(codex.handle)).toEqual({ ok: true });
      const methods = codex.requests.map((request) => request.method);
      expect(methods.indexOf('turn/interrupt')).toBeLessThan(
        methods.indexOf('thread/backgroundTerminals/list'),
      );
      expect(codex.terminalRequests()).toEqual([
        { method: 'thread/backgroundTerminals/list', params: { threadId: 'interrupt-thread' } },
        {
          method: 'thread/backgroundTerminals/list',
          params: { threadId: 'interrupt-thread', cursor: '1' },
        },
        {
          method: 'thread/backgroundTerminals/terminate',
          params: { threadId: 'interrupt-thread', processId: '1002' },
        },
      ]);
    } finally {
      await codex.stop();
    }
  });
});
