import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeAdapter, CodexAdapter } from '@pantheon/adapters';
import { NATIVE_ENV_ALLOWLIST, type AgentEvent, type SessionSpec } from '@pantheon/domain';

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(),
}));

const spec = (runtime: string): SessionSpec => ({
  platform_session_id: 'trace-session',
  project_id: 'trace-project',
  runtime,
  device_id: 'local',
  role: 'writer',
  cwd: process.cwd(),
  env_allowlist: NATIVE_ENV_ALLOWLIST,
  skills: [],
  mcp_servers: [],
  budget: { max_turns: 4, wall_time_ms: 10000 },
});
const turn = (turn_id = 'trace-turn', input = '') => ({
  turn_id,
  input,
});
function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  return child;
}
type Frame = { method: string; params?: Record<string, unknown> };
function itemFrames(item: Record<string, unknown>): Frame[] {
  return [
    { method: 'item/started', params: { item: { ...item, status: 'inProgress' } } },
    { method: 'item/completed', params: { item } },
  ];
}
async function codexTurns(turns: Frame[][]): Promise<AgentEvent[]> {
  const child = fakeChild(),
    events: AgentEvent[] = [];
  const send = (value: unknown) => child.stdout.write(JSON.stringify(value) + '\n');
  let index = 0;
  child.stdin.on('data', (data) => {
    const request = JSON.parse(String(data));
    if (request.method === 'initialize') send({ id: request.id, result: {} });
    if (request.method === 'account/read')
      send({ id: request.id, result: { account: { type: 'chatgpt', planType: 'plus' } } });
    if (request.method === 'config/read')
      send({ id: request.id, result: { config: { model_provider: 'openai' } } });
    if (request.method === 'thread/name/set') send({ id: request.id, result: {} });
    if (request.method === 'thread/start')
      send({ id: request.id, result: { thread: { id: 'trace-thread' } } });
    if (request.method === 'turn/start') {
      const id = `native-turn-${index}`;
      // Notifications may arrive before the turn/start response.
      for (const frame of turns[index++]!)
        send({
          ...frame,
          params: { threadId: 'trace-thread', turnId: id, ...frame.params },
        });
      send({ id: request.id, result: { turn: { id } } });
      const completed = {
        method: 'turn/completed',
        params: { threadId: 'trace-thread', turn: { id, status: 'completed' } },
      };
      send(completed);
      send(completed);
    }
  });
  const adapter = new CodexAdapter('fake-codex');
  const handle = await adapter.start(spec('codex'), (event) => events.push(event));
  try {
    for (let i = 0; i < turns.length; i++) {
      await adapter.send(handle, turn(`trace-turn-${i}`));
      expect(events.at(-1)).toMatchObject({ kind: 'turn.completed', status: 'completed' });
    }
    expect(events.map((event) => event.provider_sequence)).toEqual(events.map((_, i) => i + 1));
    expect(new Set(events.map((event) => event.key)).size).toBe(events.length);
    return events;
  } finally {
    child.emit('close', 0, null);
    await adapter.close(handle, Date.now() + 1000);
  }
}
/** last: the latest model request; total: the whole thread so far, as Codex reports them. */
const tokenFrame = (
  last: [input: number, output: number],
  total: [input: number, output: number],
  cached: [last: number, total: number] = [8, 800],
): Frame => ({
  method: 'thread/tokenUsage/updated',
  params: {
    tokenUsage: {
      last: {
        inputTokens: last[0],
        outputTokens: last[1],
        cachedInputTokens: cached[0],
        reasoningOutputTokens: 2,
      },
      total: { inputTokens: total[0], outputTokens: total[1], cachedInputTokens: cached[1] },
    },
  },
});

describe('Codex trace events', () => {
  it('sums every request of a turn once, without leaking counts across turns', async () => {
    const foreign = tokenFrame([700, 800], [9700, 9800]);
    const events = await codexTurns([
      [
        tokenFrame([10, 2], [1010, 102]),
        tokenFrame([120, 30], [1130, 132]),
        { ...foreign, params: { ...foreign.params, threadId: 'another-thread' } },
        { ...foreign, params: { ...foreign.params, turnId: 'unknown-turn' } },
      ],
      [{ ...foreign, params: { ...foreign.params, turnId: 'native-turn-0' } }],
      [tokenFrame([0, 0], [1130, 132])],
    ]);
    const usage = events.filter((event) => event.kind === 'usage.updated');
    expect(usage).toHaveLength(3);
    expect(usage[0]).toMatchObject({
      turn_id: 'trace-turn-0',
      input_tokens: 130,
      output_tokens: 32,
      cost_source: 'unknown',
    });
    expect(usage[1]?.input_tokens).toBeUndefined();
    expect(usage[1]?.output_tokens).toBeUndefined();
    expect(usage[2]).toMatchObject({ input_tokens: 0, output_tokens: 0 });
    for (const event of usage) expect(event.cost_usd).toBeUndefined();
    expect(
      events.some(
        (event) => event.kind === 'native' && event.native_type === 'thread/tokenUsage/updated',
      ),
    ).toBe(true);
  });

  it.each(['completed', 'failed', 'declined', 'inProgress'])(
    'maps command lifecycle events with status %s and preserves non-tool items',
    async (status) => {
      const nonTools = [
        'agentMessage',
        'userMessage',
        'reasoning',
        'plan',
        'subAgentActivity',
        'functionCallOutput',
      ];
      const events = await codexTurns([
        [
          ...itemFrames({
            id: 'command-call',
            type: 'commandExecution',
            command: 'cat example.txt',
            cwd: '/workspace',
            status,
            exitCode: status === 'completed' ? 0 : 1,
            aggregatedOutput: 'command result',
          }),
          ...nonTools.flatMap((type) => itemFrames({ id: type, type, text: 'message' })),
        ],
      ]);
      expect(events.filter((event) => event.kind === 'tool.started')).toEqual([
        expect.objectContaining({
          tool_call_id: 'command-call',
          name: 'commandExecution',
          input: { command: 'cat example.txt', cwd: '/workspace' },
          turn_id: 'trace-turn-0',
          native_type: 'item/started',
        }),
      ]);
      expect(events.filter((event) => event.kind === 'tool.completed')).toEqual([
        expect.objectContaining({
          tool_call_id: 'command-call',
          ok: status === 'completed',
          output: expect.objectContaining({ text: 'command result' }),
          turn_id: 'trace-turn-0',
          native_type: 'item/completed',
        }),
      ]);
      expect(events.filter((event) => event.kind === 'native')).toHaveLength(nonTools.length * 2);
    },
  );
});

async function claudeMessages(messages: unknown[]): Promise<AgentEvent[]> {
  vi.mocked(query).mockImplementation(
    ({ prompt }) =>
      ({
        async initializationResult() {
          return { account: { subscriptionType: 'max', apiProvider: 'firstParty' } };
        },
        close() {},
        async *[Symbol.asyncIterator]() {
          if (typeof prompt !== 'string') {
            const input = await prompt[Symbol.asyncIterator]().next();
            expect(input.done).toBe(false);
          }
          yield* messages;
        },
      }) as ReturnType<typeof query>,
  );
  const events: AgentEvent[] = [];
  let completed!: () => void;
  const done = new Promise<void>((resolve) => {
    completed = resolve;
  });
  const adapter = new ClaudeAdapter('fake-claude');
  const handle = await adapter.start(spec('claude'), (event) => {
    events.push(event);
    if (event.kind === 'turn.completed') completed();
  });
  try {
    await adapter.send(handle, turn());
    await done;
    expect(events.map((event) => event.provider_sequence)).toEqual(events.map((_, i) => i + 1));
    return events;
  } finally {
    await adapter.close(handle, Date.now() + 1000);
  }
}
const result = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: 0.12,
  usage: {
    input_tokens: 10,
    cache_read_input_tokens: 20,
    cache_creation_input_tokens: 30,
    output_tokens: 7,
  },
  // Token totals come from modelUsage, which also counts subagents and compaction.
  modelUsage: {
    'claude-model': {
      inputTokens: 10,
      cacheReadInputTokens: 20,
      cacheCreationInputTokens: 30,
      outputTokens: 7,
      contextWindow: 200000,
      costUSD: 0.12,
    },
  },
};
describe('Claude trace events', () => {
  it('maps all tool blocks, errors and nested payloads while preserving text', async () => {
    const long = 'x'.repeat(5000),
      exact = 'y'.repeat(4096);
    const messages = [
      {
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'read-call',
              name: 'Read',
              input: { path: 'file.txt', nested: { values: [long] } },
            },
            { type: 'text', text: 'reading' },
            { type: 'tool_use', id: 'failed-call', name: 'Read', input: { path: exact } },
          ],
        },
      },
      { type: 'user', message: { content: 'ordinary user text' } },
      {
        type: 'user',
        message: {
          content: [
            { type: 'text', text: 'context' },
            {
              type: 'tool_result',
              tool_use_id: 'read-call',
              content: [{ type: 'text', text: long }],
            },
            { type: 'tool_result', tool_use_id: 'failed-call', is_error: true, content: long },
          ],
        },
      },
      result,
    ];
    const events = await claudeMessages(messages);
    const started = events.filter((event) => event.kind === 'tool.started');
    expect(started).toHaveLength(2);
    expect(started[0]).toMatchObject({
      tool_call_id: 'read-call',
      name: 'Read',
      input: { path: 'file.txt', nested: { values: [long.slice(0, 4096)] }, truncated: true },
      turn_id: 'trace-turn',
      native_type: 'assistant',
    });
    expect(started[1]?.input).toEqual({ path: exact });
    expect(events.filter((event) => event.kind === 'tool.completed')).toEqual([
      expect.objectContaining({
        tool_call_id: 'read-call',
        ok: true,
        output: { content: [{ type: 'text', text: long.slice(0, 4096) }], truncated: true },
        native_type: 'user',
        turn_id: 'trace-turn',
      }),
      expect.objectContaining({
        tool_call_id: 'failed-call',
        ok: false,
        output: { content: long.slice(0, 4096), truncated: true },
      }),
    ]);
    expect(events.filter((event) => event.kind === 'message.delta')).toEqual([
      expect.objectContaining({ text: 'reading' }),
    ]);
    expect(JSON.stringify(messages)).toContain(long);
  });

  it.each(['success', 'error_during_execution'])(
    'reports result token totals and existing cost for %s',
    async (subtype) => {
      const events = await claudeMessages([{ ...result, subtype }]);
      expect(events.filter((event) => event.kind === 'usage.updated')).toEqual([
        expect.objectContaining({
          input_tokens: 60,
          output_tokens: 7,
          cost_usd: 0.12,
          cost_source: 'estimated',
        }),
      ]);
      expect(events.at(-1)).toMatchObject({
        kind: 'turn.completed',
        status: subtype === 'success' ? 'completed' : 'failed',
      });
    },
  );
});

it('preserves review finding fields used as evidence instead of truncating them as trace text', async () => {
  const input = {
    location: 'artifact',
    quote: 'q'.repeat(5000),
    evidence: 'e'.repeat(5000),
    impact: 'incorrect result',
  };
  const events = await claudeMessages([
    {
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'finding', name: 'review.finding', input }] },
    },
    result,
  ]);
  expect(events.find((event) => event.kind === 'tool.started')).toMatchObject({ input });
});
