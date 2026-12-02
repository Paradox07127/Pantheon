import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  Options,
  SDKUserMessage,
} from '../../packages/adapters/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts';
import { ClaudeAdapter } from '../../packages/adapters/src/claude.js';
import {
  NATIVE_ENV_ALLOWLIST,
  type AgentEvent,
  type SessionHandle,
  type SessionSpec,
} from '@pantheon/domain';

const roots: string[] = [];
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sessionSpec(): SessionSpec {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pantheon-streaming-')));
  roots.push(root);
  return {
    platform_session_id: 'streaming-session',
    project_id: 'streaming-project',
    runtime: 'claude',
    device_id: 'local',
    role: 'writer',
    cwd: root,
    env_allowlist: NATIVE_ENV_ALLOWLIST,
    skills: [],
    mcp_servers: [],
    budget: { max_turns: 1, wall_time_ms: 10000 },
  };
}

function channel<T>() {
  const items: T[] = [];
  let wake: (() => void) | undefined;
  let done = false;
  return {
    push(item: T) {
      items.push(item);
      wake?.();
    },
    end() {
      done = true;
      wake?.();
    },
    async *[Symbol.asyncIterator](): AsyncGenerator<T> {
      for (;;) {
        if (items.length) {
          yield items.shift()!;
          continue;
        }
        if (done) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    },
  };
}

interface FakeQuery {
  options: Options;
  inputs: SDKUserMessage[];
  output: ReturnType<typeof channel<unknown>>;
  interrupts: unknown[];
  interruptReply?: () => Promise<unknown>;
  contextReply?: () => Promise<unknown>;
  contextReads: number;
  stops: string[];
}

function fakeClaude(spawnChild = false) {
  const queries: FakeQuery[] = [];
  const queryFn = vi.fn(
    ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
      const output = channel<unknown>();
      const fake: FakeQuery = {
        options,
        inputs: [],
        output,
        interrupts: [],
        contextReads: 0,
        stops: [],
      };
      queries.push(fake);
      const child = spawnChild
        ? options.spawnClaudeCodeProcess!({
            command: process.execPath,
            args: ['-e', "process.stdin.resume(); process.stdin.on('end', () => process.exit(0));"],
            cwd: options.cwd,
            env: options.env!,
            signal: new AbortController().signal,
          })
        : undefined;
      void (async () => {
        for await (const message of prompt) fake.inputs.push(message);
      })();
      return {
        initializationResult: async () => ({
          account: { apiProvider: 'firstParty', subscriptionType: 'max' },
        }),
        close() {
          child?.stdin.end();
          output.end();
        },
        async interrupt(request?: unknown) {
          fake.interrupts.push(request);
          return fake.interruptReply?.();
        },
        async getContextUsage() {
          fake.contextReads++;
          if (!fake.contextReply) throw new Error('No context breakdown');
          return fake.contextReply();
        },
        async stopTask(taskId: string) {
          fake.stops.push(taskId);
        },
        [Symbol.asyncIterator]: () => output[Symbol.asyncIterator](),
      };
    },
  );
  return { queries, adapter: new ClaudeAdapter('fake-claude', 'test', queryFn as never), queryFn };
}

async function opened(
  f: ReturnType<typeof fakeClaude>,
  native_session_id = '',
): Promise<{ handle: SessionHandle; events: AgentEvent[] }> {
  const events: AgentEvent[] = [];
  const handle = native_session_id
    ? await f.adapter.resume(sessionSpec(), native_session_id, (event) => events.push(event))
    : await f.adapter.start(sessionSpec(), (event) => events.push(event));
  cleanup.push(() => f.adapter.close(handle, Date.now() + 1000));
  return { handle, events };
}

const init = {
  type: 'system',
  subtype: 'init',
  session_id: 'native-streaming',
  model: 'claude-model',
  tools: [],
  mcp_servers: [],
  skills: [],
};
const modelUsage = (inputTokens: number, outputTokens: number, costUSD: number) => ({
  inputTokens,
  outputTokens,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
  webSearchRequests: 0,
  costUSD,
  contextWindow: 200000,
  maxOutputTokens: 32000,
});
/** The SDK reports cost and modelUsage as running totals of the query. */
const result = (total_cost_usd: number, input_tokens = 0, output_tokens = 0) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd,
  usage: { input_tokens: 0, output_tokens: 0 },
  modelUsage: { 'claude-model': modelUsage(input_tokens, output_tokens, total_cost_usd) },
});
const interruptedResult = (total_cost_usd: number, input_tokens = 0, output_tokens = 0) => ({
  ...result(total_cost_usd, input_tokens, output_tokens),
  subtype: 'error_during_execution',
  is_error: true,
});
const streamEvent = (event: unknown, parent_tool_use_id: string | null = null) => ({
  type: 'stream_event',
  parent_tool_use_id,
  event,
});
const textDelta = (text: string, parent: string | null = null) =>
  streamEvent(
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    parent,
  );

const completions = (events: AgentEvent[]) =>
  events.filter((event) => event.kind === 'turn.completed');

it.each([true, false])(
  'requires an exact, top-level Claude handoff answer (bound result: %s)',
  async (bound) => {
    const f = fakeClaude();
    const { handle, events } = await opened(f, 'native-streaming');
    const pending = {
      turn_id: 'writer-handoff',
      input: 'Verify receipt',
      read_only: true,
      confirmation_only: true,
    } as const;
    await expect(f.adapter.send(handle, pending)).resolves.toEqual({
      turn_id: pending.turn_id,
      status: 'queued',
    });
    const q = f.queries.at(-1)!;
    await vi.waitFor(() => expect(q.inputs).toHaveLength(1));
    const nativeInput = q.inputs[0]!.uuid;
    for (const tool of ['Bash', 'Write', 'AskUserQuestion', 'mcp__external__write']) {
      const args = {
        signal: new AbortController().signal,
        toolUseID: 'attempt',
        requestId: 'approval',
      };
      await expect(q.options.canUseTool!(tool, {}, args)).resolves.toMatchObject({
        behavior: 'deny',
      });
    }
    await expect(
      f.adapter.steer(handle, { turn_id: 'other', input: 'Edit' }),
    ).resolves.toMatchObject({ status: 'queued' });
    const sendText = (uuid: string, text: string, parent: string | null, user?: string) =>
      q.output.push({
        ...init,
        type: 'assistant',
        uuid,
        parent_tool_use_id: parent,
        user_message_uuid: user,
        message: { id: 'same-assistant-message', content: [{ type: 'text', text }] },
      });
    q.output.push(init);
    sendText('other-turn', 'ACCEPT wrong', null, 'older-turn');
    sendText('first', 'ACCEPT ', null, nativeInput);
    sendText('fork', 'DECLINE example', 'subagent');
    sendText('second', 'example', null);
    sendText('second', 'example', null);
    q.output.push({
      ...result(0),
      session_id: 'native-streaming',
      result: bound ? 'ACCEPT example' : 'ACCEPT example with more text',
      user_message_uuid: nativeInput,
    });
    await vi.waitFor(() => expect(completions(events)).toHaveLength(1));
    expect(events.filter((e) => e.kind === 'turn.started')).toHaveLength(1);
    expect(events.filter((e) => e.kind === 'writer_handoff.reply_text')).toEqual(
      bound ? [expect.objectContaining({ turn_id: pending.turn_id, text: 'ACCEPT example' })] : [],
    );
  },
);

async function turn(
  f: ReturnType<typeof fakeClaude>,
  handle: SessionHandle,
  events: AgentEvent[],
  turn_id: string,
  messages: unknown[],
) {
  const before = completions(events).length;
  expect(
    await f.adapter.send(handle, {
      turn_id,
      input: `input ${turn_id}`,
    }),
  ).toEqual({ turn_id, status: 'delivered' });
  await vi.waitFor(() =>
    expect(f.queries.at(-1)?.inputs.at(-1)?.message.content).toBe(`input ${turn_id}`),
  );
  for (const message of messages) f.queries.at(-1)!.output.push(message);
  await vi.waitFor(() => expect(completions(events)).toHaveLength(before + 1));
  return events.filter((event) => event.turn_id === turn_id);
}

describe('Claude streaming session', () => {
  it('reports a lost stream and fails its running turn without replaying it', async () => {
    const f = fakeClaude();
    const { handle, events } = await opened(f);
    await f.adapter.send(handle, { turn_id: 'lost-stream-turn', input: 'Work' });
    await vi.waitFor(() => expect(f.queries[0]!.inputs).toHaveLength(1));
    f.queries[0]!.output.end();
    await vi.waitFor(() => expect(completions(events)).toHaveLength(1));
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'runtime.disconnected',
        reason: expect.stringContaining('Claude'),
      }),
    );
    expect(completions(events)[0]).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('Claude'),
    });
    expect(f.queryFn).toHaveBeenCalledOnce();
  });

  it('runs every turn of a session in one native query', async () => {
    const f = fakeClaude();
    const { handle, events } = await opened(f);
    await turn(f, handle, events, 'first-turn', [init, result(0)]);
    await turn(f, handle, events, 'second-turn', [result(0)]);
    expect(f.queryFn).toHaveBeenCalledOnce();
    expect(f.queries[0]!.inputs.map((input) => input.message.content)).toEqual([
      'input first-turn',
      'input second-turn',
    ]);
    expect(completions(events)).toEqual([
      expect.objectContaining({ turn_id: 'first-turn', status: 'completed' }),
      expect.objectContaining({ turn_id: 'second-turn', status: 'completed' }),
    ]);
  });

  it('streams text deltas in order and does not repeat the final assistant text', async () => {
    const f = fakeClaude();
    const { handle, events } = await opened(f);
    expect(f.queries[0]!.options.includePartialMessages).toBe(true);
    const turnEvents = await turn(f, handle, events, 'streamed-turn', [
      init,
      streamEvent({ type: 'message_start', message: { id: 'main-message' } }),
      textDelta('Hel'),
      textDelta('lo'),
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'main-message',
          content: [
            { type: 'text', text: 'Hello' },
            { type: 'tool_use', id: 'read-call', name: 'Read', input: {} },
          ],
        },
      },
      result(0),
    ]);
    expect(
      turnEvents.filter((event) => event.kind === 'message.delta').map((event) => event.text),
    ).toEqual(['Hel', 'lo']);
    expect(turnEvents.filter((event) => event.kind === 'tool.started')).toEqual([
      expect.objectContaining({ tool_call_id: 'read-call' }),
    ]);
  });

  it('delivers a steer into the running query', async () => {
    const f = fakeClaude();
    const { handle, events } = await opened(f);
    expect(
      await f.adapter.send(handle, {
        turn_id: 'steered-turn',
        input: 'start work',
      }),
    ).toEqual({ turn_id: 'steered-turn', status: 'delivered' });
    await vi.waitFor(() => expect(f.queries[0]!.inputs).toHaveLength(1));
    expect(
      await f.adapter.steer!(handle, {
        turn_id: 'steer-turn',
        input: 'also check the tests',
      }),
    ).toEqual({ turn_id: 'steer-turn', status: 'delivered' });
    await vi.waitFor(() =>
      expect(f.queries[0]!.inputs.map((input) => input.message.content)).toEqual([
        'start work',
        'also check the tests',
      ]),
    );
    f.queries[0]!.output.push(init);
    f.queries[0]!.output.push(result(0));
    await vi.waitFor(() => expect(completions(events)).toHaveLength(1));
    expect(f.queryFn).toHaveBeenCalledOnce();
  });

  it('keeps the turn open while a background task runs and records the turn its end starts', async () => {
    const f = fakeClaude();
    const { handle, events } = await opened(f);
    await f.adapter.send(handle, { turn_id: 'background-turn', input: 'run the tests' });
    await vi.waitFor(() => expect(f.queries[0]!.inputs).toHaveLength(1));
    const tasks = (live: { task_id: string; ambient?: boolean }[]) => ({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: live.map((task) => ({ task_type: 'local_bash', description: 'pnpm test', ...task })),
    });
    f.queries[0]!.output.push(init);
    f.queries[0]!.output.push(tasks([{ task_id: 'tests' }, { task_id: 'watcher', ambient: true }]));
    f.queries[0]!.output.push(result(0.1, 3, 2));
    await new Promise((resolve) => setImmediate(resolve));
    expect(completions(events)).toEqual([]);
    f.queries[0]!.output.push(tasks([{ task_id: 'watcher', ambient: true }]));
    f.queries[0]!.output.push({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { id: 'summary', content: [{ type: 'text', text: 'tests passed' }] },
    });
    f.queries[0]!.output.push(result(0.2, 5, 3));
    await vi.waitFor(() => expect(completions(events)).toHaveLength(1));
    expect(completions(events)[0]).toMatchObject({
      turn_id: 'background-turn',
      status: 'completed',
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'message.delta',
        turn_id: 'background-turn',
        text: 'tests passed',
      }),
    );
  });

  const backgroundTasks = (live: { task_id: string; task_type?: string; ambient?: boolean }[]) => ({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: live.map((task) => ({ task_type: 'local_bash', description: 'pnpm test', ...task })),
  });
  it('stops a background task through the SDK', async () => {
    const f = fakeClaude();
    const { handle } = await opened(f);
    await f.adapter.send(handle, { turn_id: 'stopping-turn', input: 'run the tests' });
    await vi.waitFor(() => expect(f.queries[0]!.inputs).toHaveLength(1));
    f.queries[0]!.output.push(init);
    f.queries[0]!.output.push(backgroundTasks([{ task_id: 'tests' }, { task_id: 'server' }]));
    await new Promise((resolve) => setImmediate(resolve));
    await f.adapter.stopBackground!(handle, 'server');
    expect(f.queries[0]!.stops).toEqual(['server']);
  });

  it('reports each turn cost as the change of the query total', async () => {
    const f = fakeClaude();
    const { handle, events } = await opened(f);
    const usage = (turnEvents: AgentEvent[]) =>
      turnEvents.find((event) => event.kind === 'usage.updated');
    const first = usage(await turn(f, handle, events, 'first-cost', [init, result(0.1, 3, 2)]));
    const second = usage(await turn(f, handle, events, 'second-cost', [result(0.25, 6, 4)]));
    expect(first).toMatchObject({ cost_source: 'estimated', input_tokens: 3, output_tokens: 2 });
    expect(first?.cost_usd).toBeCloseTo(0.1);
    expect(second?.cost_usd).toBeCloseTo(0.15);
    f.queries[0]!.output.end();
    await new Promise((resolve) => setImmediate(resolve));
    const resumed = usage(
      await turn(f, handle, events, 'resumed-cost', [
        { ...init, session_id: 'native-streaming' },
        result(0.4, 9, 6),
      ]),
    );
    expect(f.queryFn).toHaveBeenCalledTimes(2);
    expect(f.queries[1]!.options.resume).toBe('native-streaming');
    expect(resumed).toMatchObject({ cost_source: 'estimated', input_tokens: 3, output_tokens: 2 });
    expect(resumed?.cost_usd).toBeCloseTo(0.15);
    const after = usage(await turn(f, handle, events, 'after-resume', [result(0.5, 12, 8)]));
    expect(after?.cost_usd).toBeCloseTo(0.1);
  });

  it('interrupts the running turn with its queued inputs cancelled', async () => {
    const f = fakeClaude();
    const { handle, events } = await opened(f);
    await f.adapter.send(handle, {
      turn_id: 'interrupted-turn',
      input: 'long work',
    });
    await vi.waitFor(() => expect(f.queries[0]!.inputs).toHaveLength(1));
    f.queries[0]!.output.push(init);
    expect(await f.adapter.interrupt!(handle)).toEqual({ ok: true });
    expect(f.queries[0]!.interrupts).toEqual([{ cancelQueued: true }]);
    f.queries[0]!.output.push({ ...interruptedResult(0.1, 3, 2), queued_turn_count: 1 });
    await vi.waitFor(() => expect(completions(events)).toHaveLength(1));
    expect(completions(events)[0]).toMatchObject({
      turn_id: 'interrupted-turn',
      status: 'interrupted',
    });
    expect(completions(events)[0]).not.toHaveProperty('error', expect.any(String));
    expect(events.filter((event) => event.kind === 'usage.updated')).toEqual([
      expect.objectContaining({ turn_id: 'interrupted-turn', input_tokens: 3, output_tokens: 2 }),
    ]);
  });

  it('runs the next send on the same query after an interrupt', async () => {
    const f = fakeClaude();
    const { handle, events } = await opened(f);
    expect(await f.adapter.interrupt!(handle)).toMatchObject({
      ok: false,
      reason: expect.any(String),
    });
    await f.adapter.send(handle, {
      turn_id: 'interrupted-first',
      input: 'long work',
    });
    await vi.waitFor(() => expect(f.queries[0]!.inputs).toHaveLength(1));
    f.queries[0]!.output.push(init);
    await f.adapter.interrupt!(handle);
    f.queries[0]!.output.push(interruptedResult(0.1));
    await vi.waitFor(() => expect(completions(events)).toHaveLength(1));
    await turn(f, handle, events, 'after-interrupt', [result(0.2)]);
    expect(f.queryFn).toHaveBeenCalledOnce();
    expect(completions(events).at(-1)).toMatchObject({
      turn_id: 'after-interrupt',
      status: 'completed',
    });
  });

  it('stops the one session process on cancel and interrupts the running turn', async () => {
    const f = fakeClaude(true);
    const { handle, events } = await opened(f);
    const identity = handle.process_identity!;
    await turn(f, handle, events, 'first-process-turn', [init, result(0)]);
    await turn(f, handle, events, 'second-process-turn', [result(0)]);
    await f.adapter.send(handle, {
      turn_id: 'cancelled-turn',
      input: 'keep going',
    });
    expect(await f.adapter.cancel(handle, Date.now() + 2000)).toMatchObject({
      stopped: true,
      evidence: {
        method: 'process_group',
        members: [identity],
        exits: [{ pid: identity.pid, code: 0, signal: null }],
      },
    });
    expect(completions(events).at(-1)).toMatchObject({
      turn_id: 'cancelled-turn',
      status: 'interrupted',
    });
    expect((await f.adapter.inspect(handle)).state).toBe('exited');
  });
});
