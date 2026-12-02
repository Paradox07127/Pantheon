import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { CodexAdapter } from '../../packages/adapters/src/codex.js';
import { JsonRpcProcess } from '../../packages/adapters/src/process.js';
import { NATIVE_ENV_ALLOWLIST, type SessionSpec } from '@pantheon/domain';

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

const spec: SessionSpec = {
  platform_session_id: 'model-session',
  project_id: 'model-project',
  runtime: 'codex',
  device_id: 'local',
  role: 'writer',
  cwd: process.cwd(),
  model: 'gpt-fast',
  effort: 'low',
  env_allowlist: NATIVE_ENV_ALLOWLIST,
  skills: [],
  mcp_servers: [],
  budget: { max_turns: 1, wall_time_ms: 10000 },
};

type Request = { id: number; method: string; params: Record<string, unknown> };

/** A fake app-server that ends each turn as soon as it starts and serves model/list pages. */
function fakeAppServer(
  pages: Record<string, unknown> = {},
  config: Record<string, unknown> = { model_provider: 'openai' },
) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  const requests: Request[] = [];
  const write = (value: unknown) => child.stdout.write(JSON.stringify(value) + '\n');
  let turns = 0;
  child.stdin.on('data', (data) => {
    for (const line of String(data).split('\n').filter(Boolean)) {
      const request = JSON.parse(line) as Request;
      requests.push(request);
      if (request.method === 'initialize') write({ id: request.id, result: {} });
      if (request.method === 'account/read')
        write({ id: request.id, result: { account: { type: 'chatgpt', planType: 'plus' } } });
      if (request.method === 'config/read') write({ id: request.id, result: { config } });
      if (request.method === 'thread/name/set') write({ id: request.id, result: {} });
      if (request.method === 'thread/start' || request.method === 'thread/resume')
        write({ id: request.id, result: { thread: { id: 'model-thread' } } });
      if (request.method === 'turn/start') {
        const id = `native-turn-${++turns}`;
        write({ id: request.id, result: { turn: { id } } });
        write({
          method: 'turn/completed',
          params: { threadId: 'model-thread', turn: { id, status: 'completed' } },
        });
      }
      if (request.method === 'model/list')
        write({ id: request.id, result: pages[String(request.params.cursor ?? '')] });
    }
  });
  // The fake child has no pid, so the transport closing stands in for the process exit.
  const originalClose = JsonRpcProcess.prototype.close;
  const close = vi.spyOn(JsonRpcProcess.prototype, 'close').mockImplementation(function (
    this: JsonRpcProcess,
    deadline?: number,
  ) {
    child.emit('close', 0, null);
    return originalClose.call(this, deadline);
  });
  const turnStarts = () =>
    requests.filter((request) => request.method === 'turn/start').map((r) => r.params);
  const sent = (method: string) => requests.filter((request) => request.method === method);
  return { requests, turnStarts, sent, close };
}

describe('Codex model and effort', () => {
  it('sends the model and effort with each turn and switches them for the next turn', async () => {
    const server = fakeAppServer();
    const adapter = new CodexAdapter('fake-codex');
    const completed: string[] = [];
    const handle = await adapter.start(spec, (event) => {
      if (event.kind === 'turn.completed') completed.push(event.turn_id!);
    });
    try {
      expect(handle).toMatchObject({ requested_model: 'gpt-fast', requested_effort: 'low' });
      await adapter.send(handle, { turn_id: 'first-turn', input: 'Work' });
      await vi.waitFor(() => expect(completed).toEqual(['first-turn']));
      expect(server.turnStarts()[0]).toMatchObject({ model: 'gpt-fast', effort: 'low' });
      handle.reported_model = 'gpt-fast-reported';
      expect(await adapter.setModel!(handle, 'gpt-deep', 'xhigh')).toEqual({ ok: true });
      expect(handle.requested_model).toBe('gpt-deep');
      expect(handle.requested_effort).toBe('xhigh');
      expect(handle).not.toHaveProperty('reported_model');
      await adapter.send(handle, { turn_id: 'second-turn', input: 'More' });
      await vi.waitFor(() => expect(completed).toEqual(['first-turn', 'second-turn']));
      expect(server.turnStarts()[1]).toMatchObject({ model: 'gpt-deep', effort: 'xhigh' });
    } finally {
      await adapter.close(handle, Date.now() + 1000);
    }
  });

  const relay = {
    id: 'relay',
    protocol: 'openai-responses',
    base_url: 'https://relay.example.invalid/v1',
    api_key: 'sk-relay-key',
  };

  it.each([
    ['the subscription provider', { model_provider: 'openai' }],
    ['another backend provider', { model_provider: 'pantheon-other' }],
    ['no provider', {}],
  ])('refuses a backend session whose effective provider is %s', async (_, config) => {
    const server = fakeAppServer({}, config);
    const adapter = new CodexAdapter('fake-codex');
    await expect(adapter.start({ ...spec, backend: relay }, () => {})).rejects.toMatchObject({
      code: 'billing_channel_mismatch',
    });
    expect(server.sent('thread/start')).toEqual([]);
  });

  it('lists every page of visible models with known efforts and closes the app-server', async () => {
    const option = (reasoningEffort: string) => ({ reasoningEffort, description: '' });
    const server = fakeAppServer({
      '': {
        data: [
          {
            model: 'gpt-deep',
            displayName: 'GPT Deep',
            description: 'Deep reasoning',
            serviceTiers: [{ id: 'priority', name: 'Fast', description: 'Faster' }],
            hidden: false,
            supportedReasoningEfforts: [option('low'), option('xhigh'), option('ultra')],
            defaultReasoningEffort: 'xhigh',
            isDefault: true,
          },
          {
            model: 'gpt-hidden',
            displayName: 'Hidden',
            hidden: true,
            supportedReasoningEfforts: [option('low')],
            defaultReasoningEffort: 'low',
            isDefault: false,
          },
        ],
        nextCursor: 'second-page',
      },
      'second-page': {
        data: [
          {
            model: 'gpt-fast',
            displayName: 'GPT Fast',
            description: '',
            serviceTiers: [],
            hidden: false,
            supportedReasoningEfforts: [option('minimal'), option('ultra')],
            defaultReasoningEffort: 'ultra',
            isDefault: false,
          },
        ],
        nextCursor: null,
      },
    });
    const adapter = new CodexAdapter('fake-codex');
    expect(await adapter.models(process.cwd())).toEqual([
      {
        id: 'gpt-deep',
        label: 'GPT Deep',
        description: 'Deep reasoning',
        permission_modes: ['plan', 'auto_edit', 'full_access'],
        fast: true,
        efforts: ['low', 'xhigh', 'ultra'],
        default_effort: 'xhigh',
        default: true,
      },
      {
        id: 'gpt-fast',
        label: 'GPT Fast',
        permission_modes: ['plan', 'auto_edit', 'full_access'],
        efforts: ['minimal', 'ultra'],
        default_effort: 'ultra',
        default: false,
      },
    ]);
    expect(
      server.requests.filter((request) => request.method === 'model/list').map((r) => r.params),
    ).toEqual([{}, { cursor: 'second-page' }]);
    expect(server.close).toHaveBeenCalledOnce();
  });
});
