import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ModelInfo,
  Options,
  SDKMessage,
} from '../../packages/adapters/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts';
import { ClaudeAdapter } from '../../packages/adapters/src/claude.js';
import { NATIVE_ENV_ALLOWLIST, type AgentEvent, type SessionSpec } from '@pantheon/domain';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

function modelSpec(): SessionSpec {
  return {
    platform_session_id: 'model-session',
    project_id: 'model-project',
    runtime: 'claude',
    device_id: 'local',
    role: 'writer',
    cwd: process.cwd(),
    model: 'sonnet',
    effort: 'high',
    env_allowlist: NATIVE_ENV_ALLOWLIST,
    skills: [],
    mcp_servers: [],
    extensions: { mode: 'none' },
    budget: { max_turns: 1, wall_time_ms: 10000 },
  };
}

/** A fake SDK whose every query is a fresh stream that ends when the test ends it. */
function fakeQuery(
  models: ModelInfo[] = [],
  account: Record<string, unknown> = { apiProvider: 'firstParty', subscriptionType: 'max' },
) {
  const options: Options[] = [];
  const streams: {
    setModel: ReturnType<typeof vi.fn>;
    applyFlagSettings: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    end: () => void;
  }[] = [];
  const query = vi.fn((args: { options?: Options }) => {
    options.push(args.options!);
    const ended = Promise.withResolvers<void>();
    const stream = {
      initializationResult: async () => ({ account }),
      supportedModels: vi.fn(async () => models),
      getSettings: vi.fn(async () => ({ applied: { model: null, effort: null } })),
      setModel: vi.fn(async () => {}),
      applyFlagSettings: vi.fn(async () => {}),
      close: vi.fn(() => ended.resolve()),
      end: ended.resolve,
      async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
        await ended.promise;
      },
    };
    streams.push(stream);
    return stream;
  });
  return {
    adapter: new ClaudeAdapter('fake-claude', 'test', query as never),
    query,
    options,
    streams,
  };
}

/** What the CLI reports when ANTHROPIC_AUTH_TOKEN carries the backend key. */
const backendAccount = { tokenSource: 'ANTHROPIC_AUTH_TOKEN', apiProvider: 'firstParty' };
const backend = {
  id: 'relay',
  protocol: 'anthropic',
  base_url: 'https://relay.example.invalid/anthropic',
  api_key: 'sk-relay-key',
} as const;

async function started(spec = modelSpec(), account?: Record<string, unknown>) {
  const f = fakeQuery([], account);
  const events: AgentEvent[] = [];
  const handle = await f.adapter.start(spec, (event) => events.push(event));
  cleanup.push(() => f.adapter.close(handle, Date.now() + 1000));
  return { ...f, handle, events };
}

describe('Claude model and effort', () => {
  it('starts the query with the requested model and effort', async () => {
    const f = await started();
    expect(f.options[0]).toMatchObject({ model: 'sonnet', effort: 'high' });
    expect(f.handle).toMatchObject({ requested_model: 'sonnet', requested_effort: 'high' });
  });

  it('switches the live query and builds the next query with the new model', async () => {
    const f = await started();
    f.handle.reported_model = 'claude-sonnet-reported';
    await f.adapter.send(f.handle, { turn_id: 'first-turn', input: 'hello' });
    expect(await f.adapter.setModel!(f.handle, 'opus', 'max')).toEqual({ ok: true });
    expect(f.streams[0]!.setModel).toHaveBeenCalledWith('opus');
    expect(f.streams[0]!.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: 'max' });
    expect(f.handle.requested_model).toBe('opus');
    expect(f.handle.requested_effort).toBe('max');
    expect(f.handle).not.toHaveProperty('reported_model');
    f.streams[0]!.end();
    await vi.waitFor(() =>
      expect(f.events.filter((event) => event.kind === 'turn.completed')).toHaveLength(1),
    );
    await f.adapter.send(f.handle, { turn_id: 'second-turn', input: 'again' });
    await vi.waitFor(() => expect(f.query).toHaveBeenCalledTimes(2));
    expect(f.options[1]).toMatchObject({ model: 'opus', effort: 'max' });
  });

  it('points the query at the backend only when the spec names one', async () => {
    const relayed = await started({ ...modelSpec(), backend }, backendAccount);
    expect(relayed.options[0]!.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://relay.example.invalid/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'sk-relay-key',
    });
    expect(relayed.events.filter((event) => event.kind === 'auth.checked')).toEqual([]);
    const own = await started();
    expect(own.options[0]!.env).not.toHaveProperty('ANTHROPIC_BASE_URL');
    expect(own.options[0]!.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
  });

  it('refuses a backend session whose account does not use the backend key', async () => {
    for (const account of [
      { apiProvider: 'firstParty', subscriptionType: 'max' },
      { ...backendAccount, apiKeySource: 'ANTHROPIC_API_KEY' },
      { ...backendAccount, apiProvider: 'bedrock' },
    ])
      await expect(started({ ...modelSpec(), backend }, account)).rejects.toMatchObject({
        code: 'billing_channel_mismatch',
      });
  });

  it('lists the supported models and closes the discovery query', async () => {
    const f = fakeQuery([
      {
        value: 'default',
        displayName: 'Default (recommended)',
        description: 'Uses the recommended model',
        supportsFastMode: true,
        supportsAutoMode: true,
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high'],
      },
      { value: 'haiku', displayName: 'Haiku', description: '' },
    ]);
    expect(await f.adapter.models(process.cwd())).toEqual([
      {
        id: 'default',
        label: 'Default (recommended)',
        description: 'Uses the recommended model',
        permission_modes: ['plan', 'ask', 'auto_edit', 'auto', 'full_access'],
        fast: true,
        efforts: ['low', 'medium', 'high'],
        default_effort: null,
        default: true,
      },
      {
        id: 'haiku',
        label: 'Haiku',
        permission_modes: ['plan', 'ask', 'auto_edit', 'full_access'],
        efforts: [],
        default_effort: null,
        default: false,
      },
    ]);
    expect(f.query).toHaveBeenCalledOnce();
    expect(f.streams[0]!.close).toHaveBeenCalledOnce();
  });
});
