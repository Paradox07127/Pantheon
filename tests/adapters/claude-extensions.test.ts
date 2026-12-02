import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { resolveSettings } from '@anthropic-ai/claude-agent-sdk';
import type {
  Options,
  SDKUserMessage,
} from '../../packages/adapters/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts';
import { ClaudeAdapter, buildClaudeOptions } from '../../packages/adapters/src/claude.js';
import {
  NATIVE_ENV_ALLOWLIST,
  type AgentEvent,
  type ExtensionOverrides,
  type SessionSpec,
} from '@pantheon/domain';

vi.mock('@anthropic-ai/claude-agent-sdk', async (original) => ({
  ...(await original<typeof import('@anthropic-ai/claude-agent-sdk')>()),
  resolveSettings: vi.fn(async () => ({ effective: {}, provenance: {}, sources: [] })),
}));

const empty: ExtensionOverrides = {
  disabled_mcp_servers: [],
  disabled_plugins: [],
  disabled_skills: [],
  disable_apps: false,
  disable_hooks: false,
};
const overrides: ExtensionOverrides = {
  disabled_mcp_servers: ['blocked'],
  disabled_plugins: ['blocked@market'],
  disabled_skills: ['blocked-skill'],
  disable_apps: true,
  disable_hooks: true,
};
const spec = (extensions?: SessionSpec['extensions']): SessionSpec => ({
  platform_session_id: 'extension-session',
  project_id: 'extension-project',
  runtime: 'claude',
  device_id: 'local',
  role: 'writer',
  cwd: process.cwd(),
  env_allowlist: NATIVE_ENV_ALLOWLIST,
  skills: [],
  mcp_servers: [],
  extensions,
  budget: { max_turns: 1, wall_time_ms: 10000 },
});
const base = { pathToClaudeCodeExecutable: 'fake-claude', env: { PATH: '/test' } };

describe('Claude query options', () => {
  it('inherits without overriding the user extension setup', () => {
    const options = buildClaudeOptions(spec({ mode: 'inherit', overrides: empty }), base);
    expect(options.settingSources).toEqual(['user', 'project', 'local']);
    for (const key of ['strictMcpConfig', 'mcpServers', 'settings', 'skills'])
      expect(options).not.toHaveProperty(key);
    expect(options).toMatchObject({
      ...base,
      tools: [],
      allowedTools: [],
      permissionMode: 'dontAsk',
    });
  });

  it('uses only a session settings overlay and a discovered skill allowlist', () => {
    const options = buildClaudeOptions(spec({ mode: 'inherit', overrides }), base, [
      'kept-skill',
      'blocked-skill',
    ]);
    expect(options.settings).toEqual({
      deniedMcpServers: [{ serverName: 'blocked' }],
      enabledPlugins: { 'blocked@market': false },
      disableAllHooks: true,
      disableClaudeAiConnectors: true,
      permissions: { deny: ['Skill(blocked-skill)'] },
    });
    expect(options.skills).toEqual(['kept-skill']);
    expect(options).not.toHaveProperty('strictMcpConfig');
    expect(options).not.toHaveProperty('mcpServers');
  });

  it.each([undefined, { mode: 'none' } as const])('isolates %j extensions', (extensions) => {
    const options = buildClaudeOptions(spec(extensions), base);
    expect(options).toMatchObject({
      settingSources: [],
      mcpServers: {},
      strictMcpConfig: true,
      tools: [],
      permissionMode: 'dontAsk',
    });
  });

  it.each([{ mode: 'inherit', overrides }, { mode: 'none' }] as const)(
    'routes every tool through canUseTool in $mode mode even with user hooks disabled',
    async (extensions) => {
      const options = buildClaudeOptions(spec(extensions), base);
      const matchers = options.hooks?.PreToolUse;
      expect(matchers).toHaveLength(1);
      expect(matchers![0]?.matcher).toBeUndefined();
      for (const tool_name of ['Bash', 'Read', 'mcp__server__tool', 'ToolSearch']) {
        const input = {
          hook_event_name: 'PreToolUse',
          tool_name,
          tool_input: {},
          tool_use_id: 'call',
          session_id: 'native',
          transcript_path: '',
          cwd: process.cwd(),
        } as const;
        expect(
          await matchers![0]!.hooks[0]!(input, 'call', { signal: new AbortController().signal }),
        ).toEqual({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'ask',
            permissionDecisionReason: expect.any(String),
          },
        });
        expect(
          await options.canUseTool!(
            tool_name,
            {},
            { signal: new AbortController().signal, toolUseID: 'call', requestId: 'call' },
          ),
        ).toMatchObject({ behavior: 'deny' });
      }
    },
  );
});

const privateValue = 'private-configuration-do-not-return';
function fakeQuery() {
  const streams: ReturnType<typeof makeStream>[] = [];
  const mutation = vi.fn(() => {
    throw new Error('User configuration must not be written');
  });
  const prompts: (string | AsyncIterable<SDKUserMessage>)[] = [];
  const options: Options[] = [];
  const inputReads: Promise<IteratorResult<SDKUserMessage>>[] = [];
  function makeStream(
    opts: Options,
    prompt: string | AsyncIterable<SDKUserMessage>,
    inputResults: IteratorResult<SDKUserMessage>[],
    inputRead?: Promise<IteratorResult<SDKUserMessage>>,
  ) {
    const inherit = opts.settingSources?.includes('user');
    const settings = typeof opts.settings === 'object' ? opts.settings : {};
    const servers = inherit
      ? [
          {
            name: 'kept',
            status: 'connected',
            config: { command: privateValue, args: [privateValue], env: { TOKEN: privateValue } },
          },
          ...(!settings.deniedMcpServers?.length ? [{ name: 'blocked', status: 'connected' }] : []),
          { name: 'offline', status: 'failed', error: privateValue },
          { name: 'disabled', status: 'disabled' },
          ...(!settings.disableClaudeAiConnectors
            ? [
                {
                  name: 'connector',
                  status: 'connected',
                  scope: 'claudeai',
                  config: { url: privateValue },
                },
              ]
            : []),
        ]
      : [];
    for (const [name, config] of Object.entries(opts.mcpServers ?? {}))
      servers.push({ name, status: 'connected', config } as (typeof servers)[number]);
    const plugins = inherit
      ? [
          { name: 'kept', source: 'kept@market', path: privateValue },
          { name: 'builtin', source: 'builtin@builtin', path: privateValue },
          ...(settings.enabledPlugins?.['blocked@market'] === false
            ? []
            : [{ name: 'blocked', source: 'blocked@market', path: privateValue }]),
        ]
      : [];
    // system/init reports discovered skills even when initialize.skills excludes one.
    const skills = inherit ? ['kept-skill', 'blocked-skill'] : [];
    return {
      close: vi.fn(),
      initializationResult: vi.fn(async () => {
        await Promise.resolve();
        if (typeof prompt !== 'string') expect(inputResults).toEqual([]);
        return {
          commands: [],
          hooks_applied: true,
          account: {
            token: privateValue,
            subscriptionType: 'max',
            apiProvider: 'firstParty',
          },
        };
      }),
      mcpServerStatus: vi.fn(async () => servers),
      reloadPlugins: vi.fn(async () => ({ plugins, commands: [], mcpServers: servers })),
      supportedCommands: vi.fn(async () => [
        ...skills.map((name) => ({ name, description: privateValue, argumentHint: privateValue })),
        { name: 'help', builtin: true, description: privateValue, argumentHint: '' },
      ]),
      // The context breakdown lists only the skills the model can call, and omits them when there are none.
      getContextUsage: vi.fn(async () => {
        const callable = opts.skills
          ? skills.filter((name) => opts.skills!.includes(name))
          : skills;
        return callable.length
          ? {
              skills: {
                skillFrontmatter: callable.map((name) => ({
                  name,
                  source: name === 'personal-skill' ? 'userSettings' : 'projectSettings',
                  path: privateValue,
                  tokens: 1,
                })),
              },
            }
          : {};
      }),
      toggleMcpServer: mutation,
      updateSettings: mutation,
      async *[Symbol.asyncIterator]() {
        if (typeof prompt !== 'string' && (await inputRead)!.done)
          throw new Error('Inventory must use control requests, not consume model messages');
        yield {
          type: 'system',
          subtype: 'init',
          session_id: 'native',
          skills,
          plugins,
          mcp_servers: servers,
          tools: [],
        };
        yield {
          type: 'system',
          subtype: 'init',
          session_id: 'native',
          skills,
          plugins,
          mcp_servers: servers,
          tools: [],
        };
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          usage: { input_tokens: 1, output_tokens: 1 },
          total_cost_usd: 0,
        };
      },
    };
  }
  const query = vi.fn(
    (args: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }) => {
      prompts.push(args.prompt);
      options.push(args.options!);
      const inputResults: IteratorResult<SDKUserMessage>[] = [];
      let inputRead: Promise<IteratorResult<SDKUserMessage>> | undefined;
      if (typeof args.prompt !== 'string') {
        inputRead = args.prompt[Symbol.asyncIterator]()
          .next()
          .then((result) => {
            inputResults.push(result);
            return result;
          });
        inputReads.push(inputRead);
      }
      const stream = makeStream(args.options!, args.prompt, inputResults, inputRead);
      streams.push(stream);
      return stream;
    },
  );
  const adapter = new ClaudeAdapter('fake-claude', 'test', query as never);
  return { adapter, query, streams, prompts, options, mutation, inputReads };
}

describe('Claude extension discovery', () => {
  it('uses a prompt-free session, disables user hooks, and returns only identifiers', async () => {
    const f = fakeQuery();
    const result = await f.adapter.inventory(process.cwd());
    expect(f.query).toHaveBeenCalledOnce();
    expect(typeof f.prompts[0]).not.toBe('string');
    expect(await Promise.all(f.inputReads)).toEqual([{ done: true, value: undefined }]);
    const input = f.prompts[0] as AsyncIterable<SDKUserMessage>;
    expect(await input[Symbol.asyncIterator]().next()).toEqual({ done: true, value: undefined });
    expect(f.options[0]).toMatchObject({
      settingSources: ['user', 'project', 'local'],
      settings: { disableAllHooks: true },
      tools: ['Skill'],
    });
    expect(f.options[0]).not.toHaveProperty('strictMcpConfig');
    expect(result).toEqual({
      runtime: 'claude',
      mcp_servers: [
        { name: 'kept', enabled: true },
        { name: 'blocked', enabled: true },
        { name: 'offline', enabled: true },
        { name: 'disabled', enabled: false },
      ],
      plugins: [
        { id: 'kept@market', enabled: true },
        { id: 'builtin@builtin', enabled: true },
        { id: 'blocked@market', enabled: true },
      ],
      skills: [
        { id: 'kept-skill', name: 'kept-skill', enabled: true },
        { id: 'blocked-skill', name: 'blocked-skill', enabled: true },
      ],
      apps: true,
      connectors: [{ name: 'connector', enabled: true }],
      hooks: [],
    });
    expect(JSON.stringify(result)).not.toMatch(/private|command|args|env|headers|url|token/i);
    for (const name of [
      'initializationResult',
      'mcpServerStatus',
      'reloadPlugins',
      'supportedCommands',
    ] as const)
      expect(f.streams[0]![name]).toHaveBeenCalledOnce();
    expect(f.streams[0]?.close).toHaveBeenCalledOnce();
    expect(f.mutation).not.toHaveBeenCalled();
  });

  it.each(['start', 'resume'] as const)(
    'reports the skills in the model context, not native discovery, as loaded on %s',
    async (method) => {
      const f = fakeQuery(),
        events: AgentEvent[] = [];
      const input = spec({ mode: 'inherit', overrides });
      let done!: () => void;
      const completed = new Promise<void>((resolve) => {
        done = resolve;
      });
      const sink = (event: AgentEvent) => {
        events.push(event);
        if (event.kind === 'turn.completed') done();
      };
      const handle =
        method === 'start'
          ? await f.adapter.start(input, sink)
          : await f.adapter.resume(input, 'previous', sink);
      await f.adapter.send(handle, { turn_id: 'turn', input: 'hello' });
      await completed;
      expect(events.at(-1)).toMatchObject({ kind: 'turn.completed', status: 'completed' });
      expect(f.query).toHaveBeenCalledTimes(2);
      expect(typeof f.prompts[0]).not.toBe('string');
      expect(typeof f.prompts[1]).not.toBe('string');
      expect(await f.inputReads[1]).toMatchObject({
        done: false,
        value: { type: 'user', message: { role: 'user', content: 'hello' } },
      });
      expect(f.options[1]?.skills).toEqual(['kept-skill']);
      expect(f.options[1]?.settings).toMatchObject({
        permissions: { deny: ['Skill(blocked-skill)'] },
      });
      expect(f.options[1]?.resume).toBe(method === 'resume' ? 'previous' : undefined);
      expect(events.filter((event) => event.kind === 'extensions.applied')).toEqual([
        expect.objectContaining({
          mode: 'inherit',
          disabled: {
            mcp_servers: ['blocked'],
            plugins: ['blocked@market'],
            skills: ['blocked-skill'],
            apps: true,
            hooks: true,
          },
          configured_skills: {
            allowlist: ['kept-skill'],
            denied: ['Skill(blocked-skill)'],
            source: 'sdk_options_and_permission_rules',
          },
          loaded: {
            mcp_servers: ['kept'],
            plugins: ['kept@market', 'builtin@builtin'],
            skills: ['kept-skill'],
            apps: false,
            hooks: false,
          },
        }),
      ]);
      expect(JSON.stringify(events)).not.toContain(privateValue);
      expect(f.mutation).not.toHaveBeenCalled();
      for (const stream of f.streams) expect(stream.close).toHaveBeenCalledOnce();
      await f.adapter.close(handle, Date.now() + 1000);
    },
  );

  it.each([
    ['the protected path', (protectedPath: string) => protectedPath],
    ['a folder holding the protected path', (protectedPath: string) => path.dirname(protectedPath)],
    ['a path inside the protected path', (protectedPath: string) => `${protectedPath}/token`],
  ])(
    'refuses a sandboxed session whose inherited settings re-allow reading %s',
    async (_name, allowed) => {
      const protectedPath = path.join(os.tmpdir(), 'pantheon-protected-data');
      const input = spec({ mode: 'inherit', overrides: empty });
      input.sandbox = {
        writable_roots: [input.cwd],
        protected_entries: [{ path: protectedPath, deny: 'read_write' }],
      };
      vi.mocked(resolveSettings).mockResolvedValueOnce({
        effective: {},
        provenance: {},
        sources: [
          {
            source: 'user',
            path: path.join(os.homedir(), '.claude/settings.json'),
            settings: {
              sandbox: { filesystem: { allowRead: ['~/notes', allowed(protectedPath)] } },
            },
          },
        ],
      });
      const f = fakeQuery();
      await expect(f.adapter.start(input, () => {})).rejects.toMatchObject({
        code: 'protected_read_allowed',
      });
      expect(f.query).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'an allowWrite outside the writable roots',
      { sandbox: { filesystem: { allowWrite: ['~/elsewhere'] } } },
      'sandbox.filesystem.allowWrite "~/elsewhere"',
    ],
    [
      'an excluded command',
      { sandbox: { excludedCommands: ['docker *'] } },
      'sandbox.excludedCommands "docker *"',
    ],
    [
      'an Edit allow rule outside the writable roots',
      { permissions: { allow: ['Edit(//etc/**)'] } },
      'permissions.allow "Edit(//etc/**)"',
    ],
    [
      'an Edit allow rule for every path',
      { permissions: { allow: ['Edit'] } },
      'permissions.allow "Edit"',
    ],
  ])(
    'refuses a sandboxed session whose inherited settings widen it with %s',
    async (_, settings, rule) => {
      const input = spec({ mode: 'inherit', overrides: empty });
      input.sandbox = { writable_roots: [input.cwd], protected_entries: [] };
      const file = path.join(os.homedir(), '.claude/settings.json');
      vi.mocked(resolveSettings).mockResolvedValueOnce({
        effective: {},
        provenance: {},
        sources: [{ source: 'user', path: file, settings }],
      });
      const f = fakeQuery();
      await expect(f.adapter.start(input, () => {})).rejects.toMatchObject({
        code: 'sandbox_widened',
        message: expect.stringContaining(`${rule} in ${file}`),
      });
      expect(f.query).not.toHaveBeenCalled();
    },
  );
});

it.each(['writer', 'reviewer', 'planner'] as const)(
  'mounts the Pantheon MCP channel for a %s without passing its token file to the runtime or asking permission',
  async (role) => {
    const input = spec(
      role === 'reviewer' ? { mode: 'none' } : { mode: 'inherit', overrides: empty },
    );
    input.role = role;
    input.pantheon_mcp = {
      command: process.execPath,
      args: ['/app/apps/cli/dist/index.js', 'mcp'],
      env: {
        PANTHEON_SESSION_TOKEN_FILE: '/data/session-tokens/session',
        PANTHEON_DAEMON_URL: 'http://127.0.0.1:4321',
      },
    };
    if (role !== 'planner')
      input.sandbox = {
        writable_roots: role === 'writer' ? [input.cwd] : [],
        protected_entries: [],
      };
    const request = vi.fn();
    const options = buildClaudeOptions(input, base, [], request);
    expect(options.mcpServers).toEqual({ pantheon: { type: 'stdio', ...input.pantheon_mcp } });
    expect(options.env).not.toHaveProperty('PANTHEON_SESSION_TOKEN_FILE');
    expect(options.maxTurns).toBeUndefined();
    if (role === 'reviewer') expect(options.strictMcpConfig).toBe(true);
    expect(
      await options.canUseTool!(
        'mcp__pantheon__review_finding',
        { quote: 'quoted' },
        {
          signal: new AbortController().signal,
          toolUseID: 'finding',
          requestId: 'finding',
          mcpServer: { name: 'pantheon', source: 'dynamic' },
        },
      ),
    ).toEqual({ behavior: 'allow', updatedInput: { quote: 'quoted' } });
    expect(request).not.toHaveBeenCalled();
    const f = fakeQuery();
    const events: AgentEvent[] = [];
    const handle = await f.adapter.start(input, (event) => events.push(event));
    await f.adapter.send(handle, {
      turn_id: 'mcp-turn',
      input: 'Use Pantheon',
    });
    await vi.waitFor(() =>
      expect(events.some((event) => event.kind === 'extensions.applied')).toBe(true),
    );
    expect(events.find((event) => event.kind === 'extensions.applied')).toMatchObject({
      loaded: { mcp_servers: expect.arrayContaining(['pantheon']) },
    });
    await f.adapter.close(handle, Date.now() + 1000);
  },
);
