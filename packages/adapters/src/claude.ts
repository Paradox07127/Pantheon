import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, type UUID } from 'node:crypto';
import {
  query,
  resolveSettings,
  type AccountInfo,
  type CanUseTool,
  type EffortLevel as ClaudeEffortLevel,
  type Options,
  type PermissionResult,
  type ResolvedSettings,
  type SDKRateLimitInfo,
  type SDKResultMessage,
  type SDKUserMessage,
  type SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk';
import {
  id,
  DomainError,
  NATIVE_ENV_ALLOWLIST,
  PLAN_MODE_INSTRUCTION,
  SessionStartError,
  closeUserExtensions,
  permissionRule,
  type ApprovalQuestion,
  type BackgroundTask,
  type ContextBreakdown,
  type EffortLevel,
  type HarnessAdapter,
  type Capability,
  type CapabilityReport,
  type SessionSpec,
  type AgentEvent,
  type AgentEventSink,
  type SessionHandle,
  type UserTurn,
  type TurnAttachment,
  type DeliveryReceipt,
  type NativeStatus,
  type CancelReceipt,
  type Receipt,
  type PermissionDecision,
  type ExtensionInventory,
  type McpServerStatus,
  type McpResourceContents,
  type ExtensionOverrides,
  type ProcessIdentity,
  type RemoteLaunch,
  type RuntimeModel,
} from '@pantheon/domain';
import {
  deviceGroupOf,
  nativeEnvironment,
  processIdentity,
  readProcessIdentity,
  descendants,
  descendantRuns,
  groupHolds,
  groupMembers,
  mergeProcesses,
  realPathsOnDevice,
  realTarget,
  remoteSpawn,
  sandboxFactsOnDevice,
  report,
  stopOnDevice,
  transportEnvironment,
  validateSessionSpec,
  type DeviceProcess,
  type EventBody,
  type LeftoverProcess,
} from './process.js';
import { MIN_VERSIONS } from './capabilities.js';
import { deniedMcpServers, sessionMcpServers } from './mcp.js';
import { installedFields, notInstalled, readVersion, type Preflight } from './preflight.js';

import { imageLimit, needsYouLimit, tracePayload } from './trace.js';
import { plannerInstructions } from './planner.js';
import { nativeSessionTitle, prepareNativeState } from './native-state.js';

const READ_ONLY_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'NotebookRead',
  'WebSearch',
  'ToolSearch',
  'TodoWrite',
  'Task',
  'Agent',
  'BashOutput',
  'KillShell',
]);

const READ_ONLY_DENIAL =
  'Your plan has unfinished tasks, so this lead turn is read-only: read files, run git log, git status or git diff, act through the Pantheon tools, and leave changes to the task sessions.';
const READ_ONLY_PROGRAMS = new Set([
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
  'grep',
  'rg',
  'find',
  'pwd',
  'echo',
  'printf',
]);
const READ_ONLY_GIT = new Set([
  'log',
  'status',
  'diff',
  'show',
  'branch',
  'rev-parse',
  'ls-files',
  'blame',
]);

function simpleCommands(command: string, pipes = false): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote = '';
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote) {
      if (char === quote) quote = '';
      else if (char === '\\' && quote === '"') i++;
    } else if (char === '\\') i++;
    else if (char === "'" || char === '"') quote = char;
    else if (
      pipes
        ? char === '|'
        : char === ';' || ((char === '&' || char === '|') && command[i + 1] === char)
    ) {
      parts.push(command.slice(start, i));
      if (!pipes && char !== ';') i++;
      start = i + 1;
    }
  }
  return [...parts, command.slice(start)];
}

function readOnlyBash(
  command: string,
  spec: Pick<SessionSpec, 'cwd' | 'project_roots' | 'sandbox'>,
): boolean {
  const unredirected = command.replace(/(^|\s)(?:2>&1|[12]?>\/dev\/null)(?=$|[\s;&|])/g, '$1');
  if (/[{}*?[\]()^'"]/.test(unredirected.replace(/'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]/g, '')))
    return false;
  return simpleCommands(unredirected).every((part) => {
    if (/[<>;&`$\n\r]/.test(part)) return false;
    return readOnlyPipeline(part, spec);
  });
}

function readableDirectory(
  directory: string,
  spec: Pick<SessionSpec, 'cwd' | 'project_roots' | 'sandbox'>,
): boolean {
  if (!path.isAbsolute(directory) || directory.split('/').includes('..')) return false;
  return (
    (spec.project_roots?.map((root) => root.path) ?? [spec.cwd]).some((root) =>
      within(root, directory),
    ) &&
    !(spec.sandbox?.protected_entries ?? []).some(
      (entry) => entry.deny === 'read_write' && within(entry.path, directory),
    )
  );
}

function readOnlyPipeline(
  command: string,
  spec: Pick<SessionSpec, 'cwd' | 'project_roots' | 'sandbox'>,
): boolean {
  return simpleCommands(command, true).every((segment) => {
    const [program = '', ...args] = segment
      .trim()
      .split(/\s+/)
      .map((word) => word.replace(/["'\\]/g, ''));
    if (program === 'cd') return args.length === 1 && readableDirectory(args[0]!, spec);
    if (program === 'git') {
      let options = args;
      while (options[0] === '-C') {
        if (!readableDirectory(options[1] ?? '', spec)) return false;
        options = options.slice(2);
      }
      const [sub = '', ...rest] = options;
      if (!READ_ONLY_GIT.has(sub)) return false;
      if (sub === 'branch')
        return rest.every((arg) =>
          ['-a', '-r', '-v', '-vv', '--all', '--remotes', '--list', '--show-current'].includes(arg),
        );
      return !rest.some((arg) => /^--(output|ext-diff|textconv)/.test(arg));
    }
    if (program === 'find')
      return !args.some((arg) =>
        /^-(exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)$/.test(arg),
      );
    if (program === 'rg') return !args.some((arg) => /^--(pre|hostname-bin)/.test(arg));
    return READ_ONLY_PROGRAMS.has(program);
  });
}

const NATIVE_PERMISSION_MODES = {
  ask: 'default',
  auto_edit: 'acceptEdits',
  plan: 'plan',
  auto: 'auto',
  full_access: 'bypassPermissions',
} as const satisfies Record<NonNullable<SessionSpec['permission_mode']>, Options['permissionMode']>;

const CLAUDE_EFFORTS: Record<ClaudeEffortLevel, true> = {
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
};
const isClaudeEffort = (effort: EffortLevel): effort is ClaudeEffortLevel =>
  Object.hasOwn(CLAUDE_EFFORTS, effort);

function closeConnectors(
  overrides: ExtensionOverrides,
  listed: ExtensionInventory['connectors'],
): ExtensionOverrides {
  const opened = overrides.enabled_user_connectors;
  if (!opened || overrides.disable_apps) return overrides;
  if (!opened.length) return { ...overrides, disable_apps: true };
  return {
    ...overrides,
    disabled_mcp_servers: [
      ...new Set([
        ...overrides.disabled_mcp_servers,
        ...listed.map((connector) => connector.name).filter((name) => !opened.includes(name)),
      ]),
    ],
  };
}

function homeExtensions(
  cwd: string,
  userConfigDir?: string,
): Parameters<typeof closeUserExtensions>[1] {
  const home = os.homedir();
  const servers = new Set<string>();
  const file = path.join(home, '.claude.json');
  if (existsSync(file)) {
    const value = JSON.parse(readFileSync(file, 'utf8')) as {
      mcpServers?: object;
      projects?: Record<string, { mcpServers?: object }>;
    };
    const folders = [cwd, ...linkedMainGit(cwd).map((git) => path.dirname(git))];
    for (const entry of [
      value.mcpServers,
      ...folders.map((folder) =>
        value.projects && Object.hasOwn(value.projects, folder)
          ? value.projects[folder]!.mcpServers
          : undefined,
      ),
    ])
      for (const name of Object.keys(entry ?? {})) servers.add(name);
  }
  const skills = new Set(
    [
      path.join(home, '.claude', 'skills'),
      ...(userConfigDir ? [path.join(userConfigDir, 'skills')] : []),
    ]
      .filter((dir) => existsSync(dir))
      .flatMap((dir) =>
        readdirSync(dir).filter(
          (name) =>
            !name.startsWith('.') &&
            name !== 'synced' &&
            statSync(path.join(dir, name), { throwIfNoEntry: false })?.isDirectory(),
        ),
      ),
  );
  return {
    mcp_servers: [...servers].map((name) => ({ name, user: true })),
    skills: [...skills].map((id) => ({ id, user: true })),
  };
}

function linkedMainGit(dir: string): string[] {
  const marker = path.join(dir, '.git');
  if (!statSync(marker, { throwIfNoEntry: false })?.isFile()) return [];
  const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(marker, 'utf8'))?.[1]?.trim();
  if (!gitdir) return [];
  const worktree = path.resolve(dir, gitdir);
  const main = path.dirname(path.dirname(worktree));
  return path.basename(path.dirname(worktree)) === 'worktrees' && existsSync(main) ? [main] : [];
}

export function buildClaudeOptions(
  spec: Pick<
    SessionSpec,
    | 'cwd'
    | 'model'
    | 'effort'
    | 'extensions'
    | 'budget'
    | 'sandbox'
    | 'native_title'
    | 'control_instructions'
    | 'runtime_analysis'
    | 'read_only_shell'
  > &
    Partial<
      Pick<
        SessionSpec,
        | 'permission_mode'
        | 'allowed_rules'
        | 'fast'
        | 'ultracode'
        | 'remote'
        | 'env_allowlist'
        | 'project_roots'
        | 'mcp_servers'
        | 'user_session'
      >
    > &
    (
      | Pick<SessionSpec, 'project_id' | 'pantheon_mcp' | 'role'>
      | {
          role?: undefined;
          pantheon_mcp?: undefined;
        }
    ),
  base: Pick<
    Options,
    | 'pathToClaudeCodeExecutable'
    | 'env'
    | 'resume'
    | 'abortController'
    | 'spawnClaudeCodeProcess'
    | 'extraArgs'
  >,
  listedSkills?: readonly string[],
  requestPermission?: CanUseTool,
  permissionMode: () => SessionSpec['permission_mode'] = () => spec.permission_mode,
  allowedRules: () => SessionSpec['allowed_rules'] = () => spec.allowed_rules,
  readOnly: () => boolean = () => false,
  turnActive: () => boolean = () => true,
  mounted: (target: string) => boolean = (target) =>
    process.platform !== 'linux' || existsSync(target),
  confirmationOnly: () => boolean = () => false,
): Options {
  const overrides = spec.extensions?.mode === 'inherit' ? spec.extensions.overrides : undefined;
  const deniedSkills = (overrides?.disabled_skills ?? []).map((name) => `Skill(${name})`);
  const mcpServers = sessionMcpServers(spec);
  const settings = {
    ...(spec.fast || spec.permission_mode ? { fastMode: spec.fast === true } : {}),
    ...(spec.ultracode ? { ultracode: true } : {}),
    ...(spec.role === 'reviewer' ? { autoMemoryEnabled: false } : {}),
    ...(overrides
      ? {
          ...(overrides.disabled_mcp_servers.length
            ? {
                deniedMcpServers: deniedMcpServers(spec, overrides.disabled_mcp_servers).map(
                  (serverName) => ({ serverName }),
                ),
              }
            : {}),
          ...(overrides.disabled_plugins.length
            ? {
                enabledPlugins: Object.fromEntries(
                  overrides.disabled_plugins.map((id) => [id, false]),
                ),
              }
            : {}),
          ...(deniedSkills.length ? { permissions: { deny: deniedSkills } } : {}),
          ...(overrides.disable_hooks ? { disableAllHooks: true } : {}),
          ...(overrides.disable_apps ? { disableClaudeAiConnectors: true } : {}),
        }
      : {}),
  } satisfies NonNullable<Options['settings']>;
  const settle = (
    tool: string,
    input: Record<string, unknown>,
  ): PermissionResult | undefined | Promise<PermissionResult | undefined> => {
    if (!turnActive()) return { behavior: 'deny', message: 'Tool request has no active turn' };
    if (
      tool === 'Skill' &&
      typeof input.skill === 'string' &&
      overrides?.disabled_skills.includes(input.skill)
    )
      return { behavior: 'deny', message: 'Skill is disabled for this project session' };
    if (!spec.sandbox || spec.runtime_analysis)
      return { behavior: 'deny', message: 'Only Pantheon session tools are enabled' };
    if (spec.role === 'planner' && !['Read', 'Glob', 'Grep'].includes(tool)) {
      if (spec.read_only_shell && tool === 'Bash') {
        if (typeof input.command !== 'string' || !readOnlyBash(input.command, spec))
          return { behavior: 'deny', message: 'Only read-only shell commands are enabled' };
      } else return { behavior: 'deny', message: 'Only read-only file tools are enabled' };
    }
    if (tool === 'ToolSearch') return { behavior: 'allow', updatedInput: input };
    const after = (denial: string | undefined): PermissionResult | undefined => {
      if (denial) return { behavior: 'deny', message: denial };
      if (readOnly() && !['AskUserQuestion', 'ExitPlanMode'].includes(tool)) {
        const allowed =
          tool === 'Bash'
            ? typeof input.command === 'string' && readOnlyBash(input.command, spec)
            : READ_ONLY_TOOLS.has(tool);
        if (!allowed) return { behavior: 'deny', message: READ_ONLY_DENIAL };
        return { behavior: 'allow', updatedInput: input };
      }
    };
    return spec.remote
      ? deviceToolDenial(spec, spec.remote, tool, input, spec.env_allowlist ?? []).then(after)
      : after(toolDenial(spec, tool, input));
  };
  const mountedOnLinux = (target: string) =>
    mounted(target) ||
    (spec.sandbox?.writable_roots ?? []).some((root) => {
      const relative = path.relative(root, target);
      return (
        relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
      );
    });
  return {
    ...base,
    ...(spec.native_title ? { title: spec.native_title } : {}),
    persistSession: true,
    includeHookEvents: true,
    includePartialMessages: true,
    cwd: spec.cwd,
    ...(overrides
      ? {
          settingSources: ['user', 'project', 'local'],
          ...(overrides.disabled_skills.length && listedSkills
            ? { skills: listedSkills.filter((name) => !overrides.disabled_skills.includes(name)) }
            : {}),
        }
      : { settingSources: [], mcpServers: {}, strictMcpConfig: true }),
    ...(Object.keys(settings).length ? { settings } : {}),
    ...(mcpServers.length
      ? {
          mcpServers: Object.fromEntries(
            mcpServers.map(({ name, command, args, env }) => [
              name,
              { type: 'stdio' as const, command, args, env },
            ]),
          ),
        }
      : {}),
    ...(spec.sandbox
      ? {
          settings: {
            ...settings,
            permissions: {
              deny: [
                ...deniedSkills,
                ...spec.sandbox.protected_entries
                  .filter((entry) => !spec.user_session || entry.deny === 'read_write')
                  .flatMap((entry) =>
                    [
                      ...(entry.deny === 'read_write' ? ['Read'] : []),
                      ...(mountedOnLinux(entry.path) ? ['Edit'] : []),
                    ].flatMap((tool) => [`${tool}(/${entry.path})`, `${tool}(/${entry.path}/**)`]),
                  ),
              ],
            },
          },
        }
      : {}),
    ...(spec.sandbox && !spec.user_session
      ? {
          sandbox: {
            enabled: true,
            failIfUnavailable: true,
            autoAllowBashIfSandboxed: false,
            allowUnsandboxedCommands: false,
            allowAppleEvents: false,
            allowNestedUserNamespaces: false,
            enableWeakerNetworkIsolation: false,
            network: { allowAllUnixSockets: false },
            excludedCommands: [],
            filesystem: {
              disabled: false,
              allowWrite: spec.sandbox.writable_roots,
              denyRead: spec.sandbox.protected_entries
                .filter((entry) => entry.deny === 'read_write')
                .map((entry) => entry.path),
              denyWrite: [
                ...(spec.sandbox.writable_roots.length
                  ? []
                  : spec.remote && !spec.read_only_shell
                    ? ['/']
                    : [
                        ...new Set([
                          ...(spec.remote ? [] : [os.homedir(), ...linkedMainGit(spec.cwd)]),
                          spec.cwd,
                          ...(spec.project_roots ?? []).map((root) => root.path),
                        ]),
                      ]),
                ...spec.sandbox.protected_entries.map((entry) => entry.path).filter(mountedOnLinux),
              ],
            },
          },
        }
      : {}),
    hooks: {
      PreToolUse: [
        {
          hooks: [
            async (input) => {
              if (confirmationOnly())
                return {
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse',
                    permissionDecision: 'deny',
                    permissionDecisionReason: 'Writer confirmation cannot use tools',
                  },
                };
              const mode = permissionMode();
              if (
                input.hook_event_name === 'PreToolUse' &&
                (spec.user_session || mode === 'auto' || mode === 'full_access') &&
                !input.tool_name.startsWith('mcp__pantheon__') &&
                !['AskUserQuestion', 'ExitPlanMode'].includes(input.tool_name)
              ) {
                const settled = await settle(
                  input.tool_name,
                  (input.tool_input ?? {}) as Record<string, unknown>,
                );
                return settled?.behavior === 'deny'
                  ? {
                      hookSpecificOutput: {
                        hookEventName: 'PreToolUse',
                        permissionDecision: 'deny',
                        permissionDecisionReason: settled.message,
                      },
                    }
                  : {};
              }
              return {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'ask',
                  permissionDecisionReason: 'Pantheon decides every tool call through canUseTool',
                },
              };
            },
          ],
        },
      ],
    },
    tools: spec.runtime_analysis
      ? []
      : spec.sandbox
        ? spec.role === 'planner'
          ? spec.read_only_shell
            ? ['Read', 'Glob', 'Grep', 'Bash']
            : ['Read', 'Glob', 'Grep']
          : { type: 'preset', preset: 'claude_code' }
        : [],
    ...(spec.user_session ? {} : { allowedTools: [] }),
    permissionMode: spec.permission_mode
      ? NATIVE_PERMISSION_MODES[spec.permission_mode]
      : 'dontAsk',
    ...(spec.sandbox ? { allowDangerouslySkipPermissions: true } : {}),
    canUseTool: async (tool, input, options) => {
      if (confirmationOnly())
        return { behavior: 'deny', message: 'Writer confirmation cannot use tools' };
      if (
        spec.pantheon_mcp &&
        options.mcpServer?.source === 'dynamic' &&
        options.mcpServer.name === 'pantheon' &&
        tool.startsWith('mcp__pantheon__')
      ) {
        if (!turnActive()) return { behavior: 'deny', message: 'Tool request has no active turn' };
        if (!spec.pantheon_mcp.ask_tools?.includes(tool.slice('mcp__pantheon__'.length)))
          return { behavior: 'allow', updatedInput: input };
        if (permissionMode() !== 'plan' && allowedRules()?.includes(permissionRule(tool, input)))
          return { behavior: 'allow', updatedInput: input };
        return requestPermission
          ? requestPermission(tool, input, options)
          : { behavior: 'deny', message: 'No active permission handler' };
      }
      const pending = settle(tool, input);
      const settled = pending instanceof Promise ? await pending : pending;
      if (settled) return settled;
      const readOnlyCommand =
        tool === 'Bash' && typeof input.command === 'string' && readOnlyBash(input.command, spec);
      const mode = permissionMode();
      if (
        mode === 'plan' &&
        !READ_ONLY_TOOLS.has(tool) &&
        !readOnlyCommand &&
        !['ExitPlanMode', 'AskUserQuestion'].includes(tool)
      )
        return { behavior: 'deny', message: PLAN_MODE_INSTRUCTION };
      if (allowedRules()?.includes(permissionRule(tool, input)))
        return { behavior: 'allow', updatedInput: input };
      if (spec.user_session) {
      } else if (mode === 'ask' || mode === 'plan' || mode === 'auto') {
        if (READ_ONLY_TOOLS.has(tool) || readOnlyCommand)
          return { behavior: 'allow', updatedInput: input };
      } else if (
        spec.role === 'planner' ||
        (spec.role === 'writer'
          ? !tool.startsWith('mcp__') && !['AskUserQuestion', 'ExitPlanMode'].includes(tool)
          : [
              'Bash',
              'Read',
              'Edit',
              'Write',
              'MultiEdit',
              'NotebookEdit',
              'Glob',
              'Grep',
              'TodoWrite',
              'TaskStop',
            ].includes(tool))
      )
        return { behavior: 'allow', updatedInput: input };
      return requestPermission
        ? requestPermission(tool, input, options)
        : { behavior: 'deny', message: 'No active permission handler' };
    },
    ...(spec.runtime_analysis
      ? { systemPrompt: spec.control_instructions }
      : spec.sandbox && spec.role !== 'planner'
        ? spec.role === 'writer'
          ? {
              systemPrompt: {
                type: 'preset',
                preset: 'claude_code',
                ...(spec.control_instructions ? { append: spec.control_instructions } : {}),
              },
            }
          : {}
        : {
            systemPrompt: [
              spec.pantheon_mcp || (spec.sandbox && spec.role === 'planner')
                ? plannerInstructions(spec)
                : 'Respond to the user text only. No tools or file operations are available.',
              ...(spec.role === 'writer' && spec.control_instructions
                ? [spec.control_instructions]
                : []),
            ].join('\n\n'),
          }),
    ...(spec.sandbox || spec.pantheon_mcp ? {} : { maxTurns: spec.budget.max_turns }),
    model: spec.model,
    ...(spec.effort && isClaudeEffort(spec.effort) ? { effort: spec.effort } : {}),
  };
}

function askedQuestions(questions: unknown[]): ApprovalQuestion[] {
  return (questions as Partial<ApprovalQuestion>[]).map((q) => ({
    question: String(q.question),
    header: String(q.header ?? ''),
    options: (Array.isArray(q.options) ? q.options : []).map((option) => ({
      label: String(option.label),
      description: String(option.description ?? ''),
    })),
    multiSelect: q.multiSelect === true,
  }));
}

function toolDenial(
  spec: Pick<SessionSpec, 'cwd' | 'sandbox' | 'user_session'>,
  tool: string,
  input: Record<string, unknown>,
  resolve: (target: string) => string = realTarget,
): string | undefined {
  if (!spec.sandbox) return 'Tools are not enabled for the text probe';
  if (tool === 'Bash' && input.dangerouslyDisableSandbox && !spec.user_session)
    return 'Bash must run inside the sandbox';
  if (
    !spec.user_session &&
    (tool === 'EnterWorktree' ||
      tool === 'ExitWorktree' ||
      ((tool === 'Agent' || tool === 'Task') && input.isolation !== undefined))
  )
    return 'The session must stay in the worktree Pantheon gave it';
  const writing = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool);
  const searching = tool === 'Glob' || tool === 'Grep';
  if (!writing && !searching && tool !== 'Read') return;
  const target =
    tool === 'NotebookEdit'
      ? input.notebook_path
      : searching
        ? (input.path ?? spec.cwd)
        : input.file_path;
  if (typeof target !== 'string' || !target || target.includes('\0'))
    return 'File tool requires a valid target path';
  try {
    const resolved = resolve(path.resolve(spec.cwd, target));
    const inside = (root: string): boolean => {
      const relative = path.relative(resolve(root), resolved);
      return (
        relative === '' ||
        (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
      );
    };
    if (
      spec.sandbox.protected_entries.some(
        (entry) =>
          ((writing && !spec.user_session) || entry.deny === 'read_write') && inside(entry.path),
      )
    )
      return 'File target is protected';
    if (writing && !spec.user_session && !spec.sandbox.writable_roots.some(inside))
      return 'File writes must stay inside the writable roots';
  } catch {
    return 'Unable to resolve file target safely';
  }
}

async function deviceToolDenial(
  spec: Pick<SessionSpec, 'cwd' | 'sandbox' | 'user_session'>,
  remote: RemoteLaunch,
  tool: string,
  input: Record<string, unknown>,
  allowlist: readonly string[],
): Promise<string | undefined> {
  const asked: string[] = [];
  const lexical = toolDenial(spec, tool, input, (target) => (asked.push(target), target));
  if (!asked.length || !spec.sandbox) return lexical;
  const paths = [
    ...new Set([
      asked[0]!,
      ...spec.sandbox.protected_entries.map((entry) => entry.path),
      ...spec.sandbox.writable_roots,
    ]),
  ];
  const real = await realPathsOnDevice(remote, paths, allowlist, Date.now() + DEVICE_PATH_MS);
  if (!real) return 'Unable to resolve file target on the device';
  return toolDenial(spec, tool, input, (target) => {
    const found = real[paths.indexOf(target)];
    if (found === undefined) throw new Error('Path was not resolved on the device');
    return found;
  });
}

const within = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..');
};

const settingsBase = (cwd: string, source: string, file: string | undefined): string =>
  source === 'user' && file ? path.dirname(file) : cwd;

const settingsTarget = (entry: string, home: string, base: string): string => {
  const literal = entry.replace(/[^/]*[*?[{].*$/, '');
  return literal === '~' || literal.startsWith('~/')
    ? path.join(home, literal.slice(1))
    : path.resolve(base, literal);
};

async function refuseInheritedReadAllows(
  cwd: string,
  sandbox: NonNullable<SessionSpec['sandbox']>,
  device?: Pick<ResolvedSettings, 'sources'> & {
    home: string;
    resolve: (paths: string[]) => Promise<string[]>;
  },
): Promise<void> {
  const unreadable = sandbox.protected_entries
    .filter((entry) => entry.deny === 'read_write')
    .map((entry) => entry.path);
  if (!unreadable.length) return;
  const { sources } =
    device ?? (await resolveSettings({ cwd, settingSources: ['user', 'project', 'local'] }));
  const home = device?.home ?? os.homedir();
  const allowed = sources.flatMap(({ source, path: file, settings }) =>
    (settings.sandbox?.filesystem?.allowRead ?? []).map((entry) =>
      settingsTarget(entry, home, settingsBase(cwd, source, file)),
    ),
  );
  const real = device
    ? await device.resolve([...unreadable, ...allowed])
    : [...unreadable, ...allowed].map(realTarget);
  const denied = real.slice(0, unreadable.length);
  if (
    real
      .slice(unreadable.length)
      .some((target) => denied.some((entry) => within(entry, target) || within(target, entry)))
  )
    throw new DomainError(
      'protected_read_allowed',
      'Inherited sandbox settings allow reading a path the session must not read',
    );
}

async function refuseInheritedWriteAllows(
  cwd: string,
  sandbox: NonNullable<SessionSpec['sandbox']>,
  device?: Pick<ResolvedSettings, 'sources'> & {
    home: string;
    resolve: (paths: string[]) => Promise<string[]>;
  },
): Promise<void> {
  const { sources } =
    device ?? (await resolveSettings({ cwd, settingSources: ['user', 'project', 'local'] }));
  const home = device?.home ?? os.homedir();
  const rules = sources
    .filter((entry) => ['user', 'project', 'local'].includes(entry.source))
    .flatMap(({ source, path: file, settings }): { rule: string; target?: string }[] => {
      const base = settingsBase(cwd, source, file);
      const where = file ? ` in ${file}` : '';
      return [
        ...(settings.sandbox?.excludedCommands ?? []).map((command) => ({
          rule: `sandbox.excludedCommands ${JSON.stringify(command)}${where}`,
        })),
        ...(settings.sandbox?.filesystem?.allowWrite ?? []).map((entry) => ({
          rule: `sandbox.filesystem.allowWrite ${JSON.stringify(entry)}${where}`,
          target: settingsTarget(entry, home, base),
        })),
        ...(settings.permissions?.allow ?? []).flatMap((rule) => {
          const target = /^Edit(?:\((.*)\))?$/.exec(rule)?.[1];
          const label = `permissions.allow ${JSON.stringify(rule)}${where}`;
          if (target === undefined) return rule === 'Edit' ? [{ rule: label }] : [];
          return [
            {
              rule: label,
              target: target.startsWith('//')
                ? settingsTarget(target.slice(1), home, '/')
                : target.startsWith('/')
                  ? settingsTarget(target.slice(1), home, base)
                  : settingsTarget(target, home, cwd),
            },
          ];
        }),
      ];
    });
  if (!rules.length) return;
  const targeted = rules.filter((entry) => entry.target !== undefined);
  const paths = [...sandbox.writable_roots, ...targeted.map((entry) => entry.target!)];
  const real = device ? await device.resolve(paths) : paths.map(realTarget);
  const roots = real.slice(0, sandbox.writable_roots.length);
  const outside = new Set(
    targeted.filter((_, index) => !roots.some((root) => within(root, real[roots.length + index]!))),
  );
  const widening = rules.find((entry) => entry.target === undefined || outside.has(entry));
  if (widening)
    throw new DomainError(
      'sandbox_widened',
      `Inherited Claude settings widen the sandbox with ${widening.rule}`,
    );
}

const MANAGED_SETTINGS = [
  '/etc/claude-code/managed-settings.json',
  '/Library/Application Support/ClaudeCode/managed-settings.json',
];

async function deviceSandbox(
  spec: Pick<SessionSpec, 'cwd' | 'env' | 'env_allowlist' | 'extensions' | 'user_session'>,
  remote: RemoteLaunch,
  sandbox: NonNullable<SessionSpec['sandbox']>,
): Promise<(target: string) => boolean> {
  const unresolved = () =>
    new DomainError('sandbox_unresolved', 'Unable to check the sandbox paths on the device');
  const deadline = Date.now() + DEVICE_PATH_MS;
  const protectedPaths = sandbox.protected_entries.map((entry) => entry.path);
  const config = { ...remote.env, ...spec.env }.CLAUDE_CONFIG_DIR;
  const files: (readonly ['managed' | 'user' | 'project' | 'local', string])[] =
    spec.extensions?.mode === 'inherit' && !spec.user_session
      ? [
          ...MANAGED_SETTINGS.map((file) => ['managed', file] as const),
          ['user', config ? path.posix.join(config, 'settings.json') : '~/.claude/settings.json'],
          ['project', path.posix.join(spec.cwd, '.claude', 'settings.json')],
          ['local', path.posix.join(spec.cwd, '.claude', 'settings.local.json')],
        ]
      : [];
  const facts = await sandboxFactsOnDevice(
    remote,
    protectedPaths,
    files.map(([, file]) => file),
    spec.env_allowlist,
    deadline,
  );
  if (!facts) throw unresolved();
  if (files.length) {
    const sources = files.flatMap(([source, file], index) => {
      const text = facts.files[index];
      if (text === undefined) return [];
      let settings: {
        sandbox?: {
          excludedCommands?: unknown;
          filesystem?: { allowRead?: unknown; allowWrite?: unknown };
        };
        permissions?: { allow?: unknown };
      } | null;
      try {
        settings = JSON.parse(text);
      } catch {
        throw unresolved();
      }
      const strings = (value: unknown): string[] => {
        if (value === undefined) return [];
        if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) return value;
        throw unresolved();
      };
      return [
        {
          source,
          path: file.startsWith('~/') ? path.posix.join(facts.home, file.slice(2)) : file,
          settings: {
            sandbox: {
              excludedCommands: strings(settings?.sandbox?.excludedCommands),
              filesystem: {
                allowRead: strings(settings?.sandbox?.filesystem?.allowRead),
                allowWrite: strings(settings?.sandbox?.filesystem?.allowWrite),
              },
            },
            permissions: { allow: strings(settings?.permissions?.allow) },
          },
        },
      ];
    });
    const device = {
      sources,
      home: facts.home,
      resolve: async (paths: string[]) => {
        const real = await realPathsOnDevice(remote, paths, spec.env_allowlist, deadline);
        if (!real) throw unresolved();
        return real;
      },
    };
    await refuseInheritedReadAllows(spec.cwd, sandbox, device);
    await refuseInheritedWriteAllows(spec.cwd, sandbox, device);
  }
  return (target) => !facts.linux || facts.present[protectedPaths.indexOf(target)] === true;
}

type UserContent = SDKUserMessage['message']['content'];
type ImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
const IMAGE_MIMES: Record<ImageMime, true> = {
  'image/png': true,
  'image/jpeg': true,
  'image/gif': true,
  'image/webp': true,
};
const isImage = (attachment: TurnAttachment): attachment is TurnAttachment & { mime: ImageMime } =>
  Object.hasOwn(IMAGE_MIMES, attachment.mime);

function userContent(turn: UserTurn): UserContent {
  const attachments = turn.attachments ?? [];
  const input = [...(turn.skills ?? []).map((skill) => `/${skill.name}`), turn.input].join(' ');
  if (!attachments.length) return input;
  const files = attachments.filter((attachment) => !isImage(attachment));
  const text = files.length
    ? `${input}\n\nAttached files:\n${files.map((file) => `- ${file.path}`).join('\n')}`
    : input;
  return [
    { type: 'text', text },
    ...attachments.filter(isImage).map((image) => ({
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: image.mime,
        data: readFileSync(image.source ?? image.path).toString('base64'),
      },
    })),
  ];
}

interface TokenTotals {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens: number;
  output_tokens: number;
}

const isTokenTotals = (value: unknown): value is TokenTotals =>
  !!value &&
  typeof value === 'object' &&
  ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens'].every(
    (key) => typeof (value as Record<string, unknown>)[key] === 'number',
  );

interface ClaudeQuery {
  abort: AbortController;
  stream: ReturnType<typeof query>;
  push: (content: UserContent) => string;
  sent: Set<string>;
  discard: () => string[];
  end: () => void;
  resumed: boolean;
  cost?: number;
  tokens?: TokenTotals;
  reading: boolean;
  historyMessage?: { uuid: string; before?: string };
  background: Map<string, BackgroundTask>;
  overrides?: ExtensionOverrides;
  configuredSkills?: {
    allowlist: string[];
    denied: string[];
    source: 'sdk_options_and_permission_rules';
  };
}

interface ClaudeProcess {
  child: ChildProcessWithoutNullStreams;
  identity?: ProcessIdentity;
  exited: Promise<void>;
  exit?: NonNullable<CancelReceipt['evidence']['exits']>[number];
  groupEmpty?: boolean;
  device?: DeviceProcess;
  descendants?: LeftoverProcess[];
  members?: ProcessIdentity[];
}

const groupsObserved = process.platform !== 'win32';

function groupAlive(owned: ClaudeProcess): boolean {
  if (!groupsObserved || !owned.identity || owned.groupEmpty) return false;
  try {
    process.kill(-owned.identity.pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return true;
    owned.groupEmpty = true;
    return false;
  }
}

async function stoppedProcesses(
  processes: ClaudeProcess[],
  deadline: number,
): Promise<CancelReceipt> {
  let timer: NodeJS.Timeout | undefined;
  const pending = processes.filter((owned) => owned.identity && !owned.exit);
  if (groupsObserved)
    for (const owned of pending)
      if (!owned.device)
        owned.descendants = mergeProcesses(
          owned.descendants ?? [],
          descendants(owned.identity!.pid) ?? [],
        );
  if (pending.length && Date.now() < deadline) {
    try {
      await Promise.race([
        Promise.all(pending.map((owned) => owned.exited)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  const foreign = new Set(
    processes.filter(
      (owned) =>
        owned.exit &&
        owned.members &&
        groupAlive(owned) &&
        !groupHolds(owned.identity!.pid, owned.members),
    ),
  );
  const left = () =>
    processes.filter((owned) => owned.exit && !foreign.has(owned) && groupAlive(owned));
  const signals: NonNullable<CancelReceipt['evidence']['signals']> = [];
  const signal = (name: NodeJS.Signals) => {
    for (const { identity } of left())
      try {
        process.kill(-identity!.pid, name);
        signals.push({ pid: identity!.pid, signal: name, at: new Date().toISOString() });
      } catch {}
  };
  if (left().length) {
    signal('SIGTERM');
    const forceAt = Date.now() + Math.min(2000, Math.max(0, (deadline - Date.now()) / 2));
    let forced = false;
    while (left().length && Date.now() < deadline) {
      if (!forced && Date.now() >= forceAt) {
        signal('SIGKILL');
        forced = true;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, Math.min(10, deadline - Date.now()))),
      );
    }
  }
  for (const owned of processes)
    if (!foreign.has(owned) && groupAlive(owned)) {
      const members = groupMembers(owned.identity!.pid);
      if (members?.length) owned.members = members;
    }
  const members = processes.flatMap((owned) => (owned.identity ? [owned.identity] : []));
  const exits = processes.flatMap((owned) => (owned.exit ? [owned.exit] : []));
  const exited = processes.length > 0 && exits.length === members.length;
  let unconfirmed: string | undefined;
  for (const { device } of processes)
    if (device && !device.stopped) {
      const reason = await stopOnDevice(device, deadline);
      device.stopped = reason === undefined;
      unconfirmed ??= reason;
    }
  for (const owned of processes) owned.descendants = owned.descendants?.filter(descendantRuns);
  const escaped = processes.some((owned) => owned.descendants?.length);
  const stopped =
    exited && !left().length && !foreign.size && unconfirmed === undefined && !escaped;
  return {
    stopped,
    deadline,
    finished_at: new Date().toISOString(),
    evidence: {
      method: groupsObserved && members.length ? 'process_group' : 'none',
      members,
      ...(members.length ? { exits } : {}),
      ...(signals.length ? { signals } : {}),
    },
    ...(stopped
      ? {}
      : {
          reason: exited
            ? (unconfirmed ??
              (foreign.size
                ? 'Process group number may now belong to another process group'
                : left().length
                  ? 'Process group still has members after the deadline'
                  : 'Descendants that left the process group are still running'))
            : processes.length
              ? 'Child exit not observed by deadline'
              : 'No owned child process was observed',
        }),
  };
}

const serviceErrors = new Map<string, string>([
  ['authentication_failed', 'Authentication failed. Check the Claude Code sign-in.'],
  [
    'oauth_org_not_allowed',
    'The organization rejected this sign-in. Check the Claude Code account.',
  ],
  ['account_on_hold', 'The Claude account is on hold. Check the account status.'],
  ['verification_required', 'Complete account verification in Claude Code.'],
  ['billing_error', 'The service reported a billing error. Check the account billing settings.'],
  ['rate_limit', 'The service rate limit was reached. Wait before retrying.'],
  ['overloaded', 'The Claude service is overloaded. Retry later.'],
  [
    'invalid_request',
    'The service rejected the request. Check the selected model and request settings.',
  ],
  ['model_not_found', 'The selected model is unavailable. Check model access.'],
  ['server_error', 'The Claude service reported a server error. Retry later.'],
  ['max_output_tokens', 'The output limit was reached. Request a shorter result.'],
  ['cloud_credential_error', 'Check the credentials for the configured cloud provider.'],
  ['prompt_too_long', 'The prompt exceeds the context window. Shorten the input.'],
  ['gateway_signin_required', 'Sign in to the configured Claude gateway.'],
  ['gateway_access_denied', 'The Claude gateway denied access. Check the account permissions.'],
]);

const errorSubtypes = new Set([
  'error_during_execution',
  'error_max_turns',
  'error_max_budget_usd',
  'error_max_structured_output_retries',
]);

function claudeResultFailure(
  message: SDKResultMessage,
  assistantError: string | undefined,
  usageLimit: boolean,
): string {
  const successSubtype = message.subtype === 'success';
  const prefix = errorSubtypes.has(message.subtype)
    ? `Claude result: ${message.subtype}`
    : 'Claude turn failed';
  const texts = successSubtype
    ? [message.result]
    : Array.isArray(message.errors)
      ? message.errors
      : [];
  let status = successSubtype ? message.api_error_status : undefined;
  let fromText: string | undefined;
  for (const text of texts.slice(0, 4)) {
    if (typeof text !== 'string') continue;
    const start = text.slice(0, 256).trimStart();
    const http = /^API Error:\s*([45]\d\d)\b/i.exec(start);
    if (http && status == null) status = Number(http[1]);
    if (/^(?:not logged in|invalid API key|failed to authenticate)\b/i.test(start))
      fromText = 'authentication_failed';
    else if (/^(?:your credit balance is too low|credit balance is too low)\b/i.test(start))
      fromText = 'billing_error';
    else if (/^you(?:'|’)(?:ve hit|re out of) your (?:session |weekly )?limit\b/i.test(start))
      fromText = 'rate_limit';
  }
  const http =
    typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
      ? status
      : undefined;
  const byStatus =
    http === 401
      ? 'authentication_failed'
      : http === 429
        ? 'rate_limit'
        : http === 503 || http === 529
          ? 'overloaded'
          : http && http >= 500
            ? 'server_error'
            : undefined;
  const reason =
    serviceErrors.get(assistantError ?? '') ??
    serviceErrors.get((successSubtype ? undefined : message.startup_failure_reason) ?? '') ??
    serviceErrors.get(message.terminal_reason ?? '') ??
    serviceErrors.get(fromText ?? '') ??
    serviceErrors.get(usageLimit ? 'rate_limit' : (byStatus ?? ''));
  return `${prefix}${http ? ` (HTTP ${http})` : ''}. ${reason ?? 'Check the failed turn in Claude Code for details.'}`;
}

interface ClaudeSession {
  spec: SessionSpec;
  emit: (event: EventBody) => void;
  started: boolean;
  extensionsApplied: boolean;
  authChecked: boolean;
  processes: ClaudeProcess[];
  prepared?: ClaudeQuery;
  fastModeSeen?: string;
  costBaseline?: { native_session_id: string; total_cost_usd: number; tokens?: TokenTotals };
  autoTitle?: { input?: string };
  contextLimits?: { window?: number; autoCompactAtTokens?: number };
  appTools: Map<string, { server: string; resource_uri: string; visibility?: string[] }>;
  mcpServers?: McpServerStatus[];
  state: NativeStatus['state'];
  turn?: {
    id: string;
    compact?: true;
    historyEnd?: string;
    assistantError?: string;
    autoCompactAtTokens?: number;
    readOnly: boolean;
    confirmation: boolean;
    confirmationStarted?: boolean;
    confirmationText?: string;
    confirmationMessage?: string;
    confirmationBlocks?: Set<string>;
    confirmationAmbiguous?: boolean;
    permissions: Map<
      string,
      (
        decision: PermissionDecision,
        answers?: Record<string, string>,
        reason?: string,
        cancelled?: boolean,
      ) => void
    >;
    pauseClock: (paused: boolean) => void;
    abort: AbortController;
    sent: Set<string>;
    unanswered: Set<string>;
    interrupted?: boolean;
    release?: () => void;
    context?: ContextBreakdown;
    usage?: {
      tokens: TokenTotals;
      tokensCarried: boolean;
      cost_usd: number;
      carried: boolean;
      context_tokens?: number;
      context_window?: number;
    };
    finish: (
      status: 'completed' | 'interrupted' | 'failed',
      error?: string,
      native_type?: string,
      error_code?: string,
      resets_at?: number,
    ) => void;
  };
}

const costFile = (dir: string, native_session_id: string): string | undefined =>
  /^[A-Za-z0-9_-]+$/.test(native_session_id)
    ? path.join(dir, `.pantheon-claude-cost-${native_session_id}.json`)
    : undefined;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function appTools(
  servers: Awaited<ReturnType<ClaudeQuery['stream']['mcpServerStatus']>>,
): ClaudeSession['appTools'] {
  const tools: ClaudeSession['appTools'] = new Map();
  for (const server of servers)
    for (const tool of server.tools ?? []) {
      const ui = isObject(tool._meta?.ui) ? tool._meta.ui : undefined;
      const uri =
        typeof ui?.resourceUri === 'string' ? ui.resourceUri : tool._meta?.['ui/resourceUri'];
      if (typeof uri !== 'string' || !uri.startsWith('ui://')) continue;
      tools.set(`mcp__${server.name}__${tool.name}`, {
        server: server.name,
        resource_uri: uri,
        ...(Array.isArray(ui?.visibility)
          ? { visibility: ui.visibility.filter((item) => typeof item === 'string') }
          : {}),
      });
    }
  return tools;
}

const APP_RESULT_LIMIT = 1_048_576;

function appResult(
  block: { content?: unknown; is_error?: boolean },
  toolUseResult: unknown,
): NonNullable<Extract<AgentEvent, { kind: 'tool.completed' }>['app_result']> | undefined {
  const full =
    isObject(toolUseResult) && ('content' in toolUseResult || 'structuredContent' in toolUseResult)
      ? toolUseResult
      : undefined;
  const content = Array.isArray(full?.content)
    ? full.content
    : typeof block.content === 'string'
      ? [{ type: 'text', text: block.content }]
      : Array.isArray(block.content)
        ? block.content
        : [];
  const base = { content, ...(block.is_error !== undefined ? { isError: block.is_error } : {}) };
  const result = {
    ...base,
    ...(full?.structuredContent !== undefined ? { structuredContent: full.structuredContent } : {}),
    ...(isObject(full?._meta) ? { _meta: full._meta } : {}),
  };
  if (JSON.stringify(result).length <= APP_RESULT_LIMIT) return result;
  return JSON.stringify(base).length <= APP_RESULT_LIMIT ? base : undefined;
}

function publishedArtifact(
  toolUseResult: unknown,
): Extract<AgentEvent, { kind: 'tool.completed' }>['artifact'] {
  if (
    !isObject(toolUseResult) ||
    typeof toolUseResult.url !== 'string' ||
    typeof toolUseResult.path !== 'string'
  )
    return undefined;
  const { title, version } = toolUseResult;
  return {
    url: toolUseResult.url,
    path: toolUseResult.path,
    ...(typeof title === 'string' ? { title } : {}),
    ...(typeof version === 'string' ? { version } : {}),
  };
}

function closeQuery(session: ClaudeSession, prepared: ClaudeQuery): void {
  if (session.prepared === prepared) session.prepared = undefined;
  prepared.end();
  try {
    prepared.stream.close();
  } catch {}
}

async function readTitle(
  session: ClaudeSession,
  stream: ReturnType<typeof query>,
  description: string,
): Promise<void> {
  try {
    const title = await (
      stream as unknown as {
        generateSessionTitle(
          description: string,
          options: { persist: boolean },
        ): Promise<string | null | undefined>;
      }
    ).generateSessionTitle(description, { persist: true });
    if (!title?.trim()) return;
    session.emit({
      kind: 'title.generated',
      title,
    });
  } catch (error) {
    console.warn(
      'Claude session title was not read:',
      error instanceof Error ? error.message : String(error),
    );
  }
}

const ACCOUNT_CHECK_MS = 30_000;
const DEVICE_PATH_MS = 10_000;

const REFUSED_ARGS = new Set([
  'dangerously-skip-permissions',
  'allow-dangerously-skip-permissions',
  'permission-mode',
  'permission-prompt-tool',
  'permission-prompts',
  'settings',
  'setting-sources',
  'managed-settings',
  'project-config-root',
  'mcp-config',
  'strict-mcp-config',
  'allowed-tools',
  'allowedTools',
  'disallowedTools',
  'disallowed-tools',
  'tools',
  'model',
  'effort',
  'max-turns',
  'add-dir',
  'resume',
  'continue',
  'session-id',
  'fork-session',
  'resume-session-at',
  'resume-drops-turn',
  'no-session-persistence',
  'input-format',
  'output-format',
]);

function deviceLaunch(
  remote: RemoteLaunch,
  options: SpawnOptions,
  allowlist?: readonly string[],
  env: Record<string, string> = {},
): { command: string; args: string[] } {
  const local = nativeEnvironment(allowlist);
  return remoteSpawn(
    remote,
    options.command,
    options.args,
    options.cwd,
    Object.fromEntries(
      Object.entries(options.env).filter(
        (entry): entry is [string, string] =>
          (entry[0] in env || !(entry[0] in local)) && entry[1] !== undefined,
      ),
    ),
  );
}

function extraArgs(args: readonly string[]): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  const set = (flag: string, value: string | null) => {
    if (!Object.hasOwn(result, flag)) result[flag] = value;
    else if (value !== null) {
      delete result[`${flag}=${value}`];
      result[`${flag}=${value}`] = null;
    }
  };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (!arg.startsWith('--') || arg === '--')
      throw new DomainError('invalid_user_config', `Claude argument ${arg} is not a --flag`);
    const [flag = '', inline] = arg.slice(2).split(/=(.*)/s);
    if (REFUSED_ARGS.has(flag))
      throw new DomainError('invalid_user_config', `Claude argument --${flag} is not allowed`);
    const next = args[index + 1];
    if (inline !== undefined) set(flag, inline);
    else if (next !== undefined && !next.startsWith('-')) {
      set(flag, next);
      index++;
    } else set(flag, null);
  }
  return result;
}

type AccountCheck =
  { state: 'ok'; plan?: string } | { state: 'logged_out' | 'unsupported_channel'; reason: string };

function checkAccount(account: AccountInfo | undefined, backend: boolean): AccountCheck {
  if (!account) return { state: 'logged_out', reason: 'Unverified account channel' };
  if (account.apiKeySource) return { state: 'unsupported_channel', reason: 'API key channel' };
  if (account.apiProvider !== 'firstParty')
    return { state: 'unsupported_channel', reason: 'Non-first-party provider' };
  if (backend) {
    if (account.tokenSource !== 'ANTHROPIC_AUTH_TOKEN')
      return { state: 'unsupported_channel', reason: 'Account does not use the backend key' };
    return { state: 'ok' };
  }
  if (account.tokenSource !== undefined)
    return {
      state: account.tokenSource === 'none' ? 'logged_out' : 'unsupported_channel',
      reason: 'Non-claude.ai token source',
    };
  if (typeof account.subscriptionType !== 'string')
    return { state: 'unsupported_channel', reason: 'No claude.ai subscription' };
  return { state: 'ok', plan: account.subscriptionType };
}

const OWN_CAPABILITIES: Record<string, Capability> = {
  conversation_rollback: {
    status: 'supported',
    evidence:
      'Agent SDK Options.resumeSessionAt with resume and forkSession resumes through an exact message UUID; not live-verified',
  },
  fork_within_turn: {
    status: 'supported',
    evidence:
      'Agent SDK resumeSessionAt accepts chain-entry UUIDs inside a turn; not live-verified',
  },
  manual_compaction: {
    status: 'supported',
    evidence:
      'The SDK accepts /compact with optional instructions as a query prompt; not live-verified',
  },
  compaction_instructions: {
    status: 'supported',
    evidence: 'The text after /compact is the instructions; not live-verified',
  },
  turn_write_unlock: {
    status: 'supported',
    evidence:
      'setTurnReadOnly changes the read-only flag that canUseTool reads on each tool call of the running turn',
  },
  turn_model_change: {
    status: 'supported',
    evidence: 'setModel sets the model of the running SDK query',
  },
};

export class ClaudeAdapter implements HarnessAdapter {
  readonly supportsHandoffConfirmation = true;
  name = 'claude';
  backendProtocols = ['anthropic'] as const;
  questionTool = 'AskUserQuestion';
  generatesTitles = true;
  report: CapabilityReport;
  private sessions = new WeakMap<SessionHandle, ClaudeSession>();
  private readonly userCostBaselines = new Map<
    string,
    NonNullable<ClaudeSession['costBaseline']>
  >();
  private readonly extraArgs: Record<string, string | null>;
  private readonly artifacts: boolean;
  constructor(
    readonly binary = 'claude',
    version = 'unprobed',
    private readonly queryFn: typeof query = query,
    options: { args?: string[]; artifacts?: boolean } = {},
  ) {
    this.extraArgs = extraArgs(options.args ?? []);
    this.artifacts = options.artifacts ?? true;
    this.report = report('claude', version, false, OWN_CAPABILITIES);
  }
  async probe() {
    return this.report;
  }
  async reconnect(): Promise<void> {
    const found = await this.preflight();
    if (!found.installed || found.error || found.auth.reason === 'timeout')
      throw new Error(found.error ?? found.auth.reason ?? 'Claude runtime could not start');
  }
  async mcpStatus(cwd: string, handle?: SessionHandle): Promise<McpServerStatus[]> {
    const session = handle ? this.sessions.get(handle) : undefined;
    const live = session?.prepared?.stream;
    if (handle && !live) return session?.mcpServers ?? [];
    let closeInput!: () => void;
    const closed = new Promise<void>((resolve) => {
      closeInput = resolve;
    });
    const stream =
      live ??
      this.queryFn({
        prompt: (async function* (): AsyncGenerator<SDKUserMessage> {
          await closed;
        })(),
        options: buildClaudeOptions(
          {
            cwd,
            extensions: {
              mode: 'inherit',
              overrides: {
                disabled_mcp_servers: [],
                disabled_plugins: [],
                disabled_skills: [],
                disable_apps: false,
                disable_hooks: true,
              },
            },
            budget: { max_turns: 1, wall_time_ms: 10000 },
          },
          {
            pathToClaudeCodeExecutable: this.binary,
            env: nativeEnvironment(),
            extraArgs: this.extraArgs,
          },
        ),
      });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        (async () => {
          await stream.initializationResult();
          const servers = (await stream.mcpServerStatus()).map((server) => ({
            name: server.name,
            state: server.status === 'needs-auth' ? ('needs_sign_in' as const) : server.status,
          }));
          if (session) session.mcpServers = servers;
          return servers;
        })(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Claude MCP status deadline exceeded')), 10000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      closeInput();
      if (!live) stream.close();
    }
  }
  async readMcpResource(
    handle: SessionHandle,
    server: string,
    uri: string,
  ): Promise<McpResourceContents> {
    const stream = this.sessions.get(handle)?.prepared?.stream;
    if (!stream) throw new Error('Claude session has no live query');
    return stream.readMcpResource(server, uri);
  }
  async preflight(): Promise<Preflight> {
    let version: string;
    try {
      version = await readVersion(this.binary);
    } catch (error) {
      if (this.report.version !== 'unprobed')
        this.report = report('claude', 'unprobed', false, OWN_CAPABILITIES);
      return notInstalled(MIN_VERSIONS.claude, error);
    }
    if (this.report.version !== version)
      this.report = report('claude', version, false, OWN_CAPABILITIES);
    const installed = installedFields(version, MIN_VERSIONS.claude);
    let closeInput!: () => void;
    const closed = new Promise<void>((resolve) => {
      closeInput = resolve;
    });
    const prompt = (async function* (): AsyncGenerator<SDKUserMessage> {
      await closed;
    })();
    let stream: ReturnType<typeof query> | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      stream = this.queryFn({
        prompt,
        options: buildClaudeOptions(
          {
            cwd: os.tmpdir(),
            extensions: {
              mode: 'inherit',
              overrides: {
                disabled_mcp_servers: [],
                disabled_plugins: [],
                disabled_skills: [],
                disable_apps: false,
                disable_hooks: true,
              },
            },
            budget: { max_turns: 1, wall_time_ms: 15000 },
          },
          {
            pathToClaudeCodeExecutable: this.binary,
            env: nativeEnvironment(),
            extraArgs: this.extraArgs,
          },
        ),
      });
      const initialized = await Promise.race([
        stream.initializationResult(),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), 15000);
        }),
      ]);
      if (initialized === 'timeout')
        return { ...installed, auth: { state: 'unknown', reason: 'timeout' } };
      const account = initialized?.account;
      const checked = checkAccount(account, false);
      return {
        ...installed,
        auth:
          checked.state === 'ok'
            ? {
                state: 'ok',
                ...(account?.email ? { email: account.email } : {}),
                ...(checked.plan !== undefined ? { plan: checked.plan } : {}),
              }
            : checked,
      };
    } catch (error) {
      return {
        ...installed,
        auth: { state: 'unknown' },
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
      closeInput();
      stream?.close();
    }
  }
  async inventory(
    cwd: string,
    session?: ExtensionOverrides,
    remote?: RemoteLaunch,
  ): Promise<ExtensionInventory> {
    let closeInput!: () => void;
    const closed = new Promise<void>((resolve) => {
      closeInput = resolve;
    });
    const prompt = (async function* (): AsyncGenerator<SDKUserMessage> {
      await closed;
    })();
    let stream: ReturnType<typeof query> | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      stream = this.queryFn({
        prompt,
        options: {
          ...buildClaudeOptions(
            {
              cwd,
              extensions: {
                mode: 'inherit',
                overrides: {
                  disabled_mcp_servers: session?.disabled_mcp_servers ?? [],
                  disabled_plugins: session?.disabled_plugins ?? [],
                  disabled_skills: [],
                  disable_apps: session?.disable_apps ?? false,
                  disable_hooks: true,
                },
              },
              budget: { max_turns: 1, wall_time_ms: 10000 },
            },
            {
              pathToClaudeCodeExecutable: remote?.binary ?? this.binary,
              env: remote ? {} : nativeEnvironment(),
              extraArgs: this.extraArgs,
              ...(remote
                ? {
                    spawnClaudeCodeProcess: (options: SpawnOptions) => {
                      const launch = deviceLaunch(
                        { ...remote, transport: remote.plain_transport ?? remote.transport },
                        options,
                      );
                      const child = spawn(launch.command, launch.args, {
                        env: transportEnvironment(NATIVE_ENV_ALLOWLIST),
                        signal: options.signal,
                        windowsHide: true,
                        stdio: ['pipe', 'pipe', 'pipe'],
                      });
                      child.stderr.resume();
                      child.stderr.on('error', () => {});
                      return child;
                    },
                  }
                : {}),
            },
          ),
          tools: ['Skill'],
        },
      });
      const result = (async () => {
        await stream!.initializationResult();
        const plugins = await stream!.reloadPlugins();
        const [servers, skills, settings, usage] = await Promise.all([
          stream!.mcpServerStatus(),
          stream!.supportedCommands(),
          remote
            ? undefined
            : resolveSettings({ cwd, settingSources: ['user', 'project', 'local'] }),
          stream!.getContextUsage({ detail: 'summary' }),
        ]);
        const connector = (server: (typeof servers)[number]) =>
          server.source === 'claudeai' || server.scope === 'claudeai';
        const userSkills = new Set(
          (usage.skills?.skillFrontmatter ?? [])
            .filter((skill) => skill.source === 'userSettings')
            .map((skill) => skill.name),
        );
        return {
          runtime: this.name,
          mcp_servers: servers
            .filter((server) => !connector(server))
            .map((server) => ({
              name: server.name,
              enabled: server.status !== 'disabled',
              ...(server.scope === 'user' || server.scope === 'local' ? { user: true } : {}),
            })),
          plugins: plugins.plugins.flatMap((plugin) =>
            plugin.source ? [{ id: plugin.source, enabled: true }] : [],
          ),
          skills: skills
            .filter((skill) => !skill.builtin)
            .map((skill) => ({
              id: skill.name,
              name: skill.name,
              enabled: true,
              ...(userSkills.has(skill.name) ? { user: true } : {}),
            })),
          apps: servers.some((server) => server.status !== 'disabled' && connector(server)),
          connectors: servers
            .filter(connector)
            .map((server) => ({ name: server.name, enabled: server.status !== 'disabled' })),
          hooks: [],
          ...(typeof settings?.effective.disableAllHooks === 'boolean'
            ? { hooks_enabled: !settings.effective.disableAllHooks }
            : {}),
        };
      })();
      return await Promise.race([
        result,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Inventory deadline exceeded')), 10000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      closeInput();
      stream?.close();
    }
  }
  async models(cwd: string): Promise<RuntimeModel[]> {
    let closeInput!: () => void;
    const closed = new Promise<void>((resolve) => {
      closeInput = resolve;
    });
    const prompt = (async function* (): AsyncGenerator<SDKUserMessage> {
      await closed;
    })();
    let stream: ReturnType<typeof query> | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      stream = this.queryFn({
        prompt,
        options: buildClaudeOptions(
          {
            cwd,
            extensions: {
              mode: 'inherit',
              overrides: {
                disabled_mcp_servers: [],
                disabled_plugins: [],
                disabled_skills: [],
                disable_apps: false,
                disable_hooks: true,
              },
            },
            budget: { max_turns: 1, wall_time_ms: 10000 },
          },
          {
            pathToClaudeCodeExecutable: this.binary,
            env: nativeEnvironment(),
            extraArgs: this.extraArgs,
          },
        ),
      });
      const result = (async () => {
        await stream!.initializationResult();
        const [listed, settings] = await Promise.all([
          stream!.supportedModels(),
          (
            stream as unknown as {
              getSettings(): Promise<{
                applied: { model: string | null; effort: ClaudeEffortLevel | null };
              }>;
            }
          ).getSettings(),
        ]);
        const { applied } = settings;
        return listed.map<RuntimeModel>((model) => ({
          id: model.value,
          label: model.displayName,
          ...(model.description ? { description: model.description } : {}),
          permission_modes: [
            'plan',
            'ask',
            'auto_edit',
            ...(model.supportsAutoMode ? ['auto' as const] : []),
            'full_access',
          ],
          ...(model.supportsFastMode ? { fast: true as const } : {}),
          efforts: model.supportedEffortLevels ?? [],
          default_effort:
            model.resolvedModel !== undefined && model.resolvedModel === applied.model
              ? applied.effort
              : null,
          default: model.value === 'default',
          ...(model.resolvedModel ? { resolved: model.resolvedModel } : {}),
        }));
      })();
      return await Promise.race([
        result,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Model list deadline exceeded')), 10000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      closeInput();
      stream?.close();
    }
  }
  async start(spec: SessionSpec, emit: AgentEventSink): Promise<SessionHandle> {
    return this.resume(spec, '', emit);
  }
  private async prepareQuery(
    session: ClaudeSession,
    handle: SessionHandle,
    abort = new AbortController(),
  ): Promise<ClaudeQuery> {
    const spec = session.spec;
    const mounted =
      spec.remote &&
      spec.sandbox &&
      (spec.sandbox.protected_entries.length || spec.extensions?.mode === 'inherit')
        ? await deviceSandbox(spec, spec.remote, spec.sandbox)
        : undefined;
    if (!spec.remote && spec.sandbox && spec.extensions?.mode === 'inherit' && !spec.user_session) {
      await refuseInheritedReadAllows(spec.cwd, spec.sandbox);
      await refuseInheritedWriteAllows(spec.cwd, spec.sandbox);
    }
    const inherited = spec.extensions?.mode === 'inherit' ? spec.extensions.overrides : undefined;
    const connectorsOpened =
      !!inherited && !inherited.disable_apps && !!inherited.enabled_user_connectors?.length;
    const projected = !!spec.native_state_dir && !spec.remote;
    const listing =
      inherited &&
      (connectorsOpened ||
        (!projected &&
          (inherited.disabled_skills.length ||
            inherited.enabled_user_mcp_servers ||
            inherited.enabled_user_skills)));
    const probed =
      inherited && !projected && !spec.remote
        ? closeUserExtensions(inherited, {
            mcp_servers: homeExtensions(spec.cwd, spec.user_config_dir).mcp_servers,
            skills: [],
          })
        : inherited;
    const listed = listing
      ? await this.inventory(spec.cwd, probed, spec.remote).catch((error) => {
          if (!projected) throw error;
          console.warn(
            'Claude extensions were not listed:',
            error instanceof Error ? error.message : String(error),
          );
          return undefined;
        })
      : undefined;
    const closed =
      inherited &&
      (projected
        ? closeUserExtensions(inherited, homeExtensions(spec.cwd, spec.user_config_dir))
        : listed
          ? closeUserExtensions(probed!, listed)
          : inherited);
    const overrides =
      closed &&
      (connectorsOpened && !listed
        ? { ...closed, disable_apps: true }
        : closeConnectors(closed, listed?.connectors ?? []));
    const listedSkills = listed?.skills.map((skill) => skill.id);
    const resumed = !!handle.native_session_id || !!spec.native_fork;
    const inputs: { content: UserContent; uuid: UUID }[] = [];
    let ended = false;
    let wake: (() => void) | undefined;
    const push = (content: UserContent) => {
      const uuid = randomUUID();
      inputs.push({ content, uuid });
      wake?.();
      return uuid;
    };
    const end = () => {
      ended = true;
      wake?.();
    };
    const prompt = (async function* (): AsyncGenerator<SDKUserMessage> {
      for (;;) {
        while (inputs.length && !abort.signal.aborted) {
          const { content, uuid } = inputs.shift()!;
          yield {
            type: 'user',
            message: { role: 'user', content },
            parent_tool_use_id: null,
            uuid,
            session_id: handle.native_session_id,
          };
        }
        if (ended || abort.signal.aborted) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    })();
    let stream: ReturnType<typeof query> | undefined;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: () => void = () => {};
    const artifactEnv: Record<string, string> =
      this.artifacts && !spec.backend ? { CLAUDE_CODE_ARTIFACT: '1' } : {};
    try {
      if (abort.signal.aborted) throw new DomainError('query_aborted', 'Query aborted');
      stream = this.queryFn({
        prompt,
        options: buildClaudeOptions(
          {
            ...spec,
            native_title: handle.native_title,
            ...(overrides ? { extensions: { mode: 'inherit' as const, overrides } } : {}),
          },
          {
            pathToClaudeCodeExecutable: spec.remote?.binary ?? this.binary,
            env: spec.remote
              ? { ...spec.env, ...artifactEnv }
              : {
                  ...spec.env,
                  ...nativeEnvironment(spec.env_allowlist),
                  ...(spec.env?.TMPDIR ? { TMPDIR: spec.env.TMPDIR } : {}),
                  ...prepareNativeState('claude', spec).env,
                  ...(spec.backend
                    ? {
                        ANTHROPIC_BASE_URL: spec.backend.base_url,
                        ANTHROPIC_AUTH_TOKEN: spec.backend.api_key,
                      }
                    : {}),
                  ...artifactEnv,
                },
            resume: spec.native_fork?.session_id ?? (handle.native_session_id || undefined),
            ...(spec.native_fork
              ? { resumeSessionAt: spec.native_fork.after, forkSession: true }
              : {}),
            abortController: abort,
            extraArgs: this.extraArgs,
            spawnClaudeCodeProcess: (options) => {
              const launch = spec.remote
                ? deviceLaunch(spec.remote, options, spec.env_allowlist, {
                    ...spec.env,
                    ...artifactEnv,
                  })
                : undefined;
              const child = spawn(
                launch?.command ?? options.command,
                launch?.args ?? options.args,
                {
                  cwd: launch ? undefined : options.cwd,
                  env: launch ? transportEnvironment(spec.env_allowlist) : options.env,
                  signal: options.signal,
                  detached: groupsObserved,
                  windowsHide: true,
                  stdio: ['pipe', 'pipe', 'pipe'],
                },
              );
              child.stderr.resume();
              child.stderr.on('error', () => {});
              const owned: ClaudeProcess = { child, exited: Promise.resolve() };
              owned.exited = new Promise<void>((resolve) => {
                child.once('exit', (code, signal) => {
                  if (child.pid) owned.exit = { pid: child.pid, code, signal };
                  groupAlive(owned);
                  if (!ended && !abort.signal.aborted && session.prepared?.abort === abort) {
                    const reason = `Claude runtime connection lost: process exited (${signal ?? code})`;
                    session.state = 'exited';
                    session.emit({
                      kind: 'runtime.disconnected',
                      reason,
                    });
                    session.turn?.finish('failed', reason);
                  }
                  resolve();
                });
                child.once('error', () => {
                  if (!child.pid) resolve();
                });
              });
              if (launch)
                owned.device = {
                  remote: spec.remote!,
                  group: deviceGroupOf(child),
                  allowlist: spec.env_allowlist,
                };
              session.processes.push(owned);
              if (child.pid) {
                owned.identity = processIdentity(child.pid);
                handle.process_identity = owned.identity;
              }
              return child;
            },
          },
          listedSkills,
          async (tool, input, options) => {
            const turn = session.turn;
            if (!turn || abort.signal.aborted || options.signal.aborted)
              return { behavior: 'deny', message: 'Tool request has no active turn' };
            const request_id = id();
            return new Promise((resolve) => {
              const onAbort = () => answer('deny', undefined, undefined, true);
              const answer = (
                decision: PermissionDecision,
                answers?: Record<string, string>,
                reason?: string,
                cancelled?: boolean,
              ) => {
                if (!turn.permissions.delete(request_id)) return;
                if (!turn.permissions.size) turn.pauseClock(false);
                abort.signal.removeEventListener('abort', onAbort);
                options.signal.removeEventListener('abort', onAbort);
                const settle = (denial: string | undefined) => {
                  if (denial) decision = 'deny';
                  if (decision === 'allow_session') {
                    const rule = permissionRule(tool, input),
                      rules = session.spec.allowed_rules ?? [];
                    if (!rules.includes(rule))
                      session.spec = { ...session.spec, allowed_rules: [...rules, rule] };
                  }
                  session.emit({
                    turn_id: turn.id,
                    kind: 'permission.resolved',
                    request_id,
                    decision,
                    ...(cancelled ? { cancelled: true } : {}),
                  });
                  resolve(
                    decision === 'deny'
                      ? { behavior: 'deny', message: denial ?? reason ?? 'Tool request denied' }
                      : {
                          behavior: 'allow',
                          updatedInput: answers ? { questions: input.questions, answers } : input,
                        },
                  );
                };
                const pantheonTool =
                  options.mcpServer?.source === 'dynamic' &&
                  options.mcpServer.name === 'pantheon' &&
                  tool.startsWith('mcp__pantheon__');
                const readOnlyDenied = () =>
                  turn.readOnly &&
                  !pantheonTool &&
                  !['AskUserQuestion', 'ExitPlanMode'].includes(tool) &&
                  !(tool === 'Bash'
                    ? typeof input.command === 'string' && readOnlyBash(input.command, spec)
                    : READ_ONLY_TOOLS.has(tool));
                if (decision !== 'deny' && readOnlyDenied()) settle(READ_ONLY_DENIAL);
                else if (decision !== 'deny' && spec.remote)
                  void deviceToolDenial(spec, spec.remote, tool, input, spec.env_allowlist).then(
                    (denial) =>
                      settle(
                        denial ??
                          (session.turn !== turn
                            ? 'Tool request has no active turn'
                            : readOnlyDenied()
                              ? READ_ONLY_DENIAL
                              : undefined),
                      ),
                  );
                else settle(decision !== 'deny' ? toolDenial(spec, tool, input) : undefined);
              };
              turn.permissions.set(request_id, answer);
              if (turn.permissions.size === 1) turn.pauseClock(true);
              abort.signal.addEventListener('abort', onAbort, { once: true });
              options.signal.addEventListener('abort', onAbort, { once: true });
              session.emit({
                turn_id: turn.id,
                kind: 'permission.requested',
                request_id,
                tool,
                ...(tool === 'Bash' &&
                typeof input.command === 'string' &&
                input.dangerouslyDisableSandbox !== true
                  ? { command: input.command }
                  : {}),
                rule: permissionRule(tool, input),
                project_rule_supported: true,
                detail: {
                  input: tracePayload(input),
                  tool_call_id: options.toolUseID,
                  ...(tool === 'AskUserQuestion' && Array.isArray(input.questions)
                    ? { questions: askedQuestions(input.questions) }
                    : {}),
                },
              });
            });
          },
          () => session.spec.permission_mode,
          () => session.spec.allowed_rules,
          () => session.turn?.readOnly === true,
          () => !!session.turn && !abort.signal.aborted,
          mounted,
          () => session.turn?.confirmation === true,
        ),
      });
      const initialized = await Promise.race([
        stream.initializationResult(),
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(new DomainError('query_aborted', 'Query aborted'));
          abort.signal.addEventListener('abort', onAbort, { once: true });
          if (abort.signal.aborted) onAbort();
          timer = setTimeout(
            () => reject(new DomainError('account_check_timeout', 'Account check timed out')),
            Math.min(spec.budget.wall_time_ms, ACCOUNT_CHECK_MS),
          );
        }),
      ]);
      const checked = checkAccount(initialized?.account, !!spec.backend);
      if (checked.state !== 'ok') throw new DomainError('billing_channel_mismatch', checked.reason);
      if (abort.signal.aborted) throw new DomainError('query_aborted', 'Query aborted');
      if (!spec.backend && !session.authChecked) {
        session.authChecked = true;
        session.emit({
          kind: 'auth.checked',
          channel: 'subscription',
          method: 'claude.ai',
          ...(checked.plan !== undefined ? { plan: checked.plan } : {}),
        });
      }
      return {
        abort,
        stream,
        overrides,
        push,
        sent: new Set(),
        discard: () => inputs.splice(0).map((input) => input.uuid),
        end,
        resumed,
        ...(resumed && session.costBaseline?.native_session_id === handle.native_session_id
          ? {
              cost: session.costBaseline.total_cost_usd,
              ...(session.costBaseline.tokens ? { tokens: session.costBaseline.tokens } : {}),
            }
          : {}),
        reading: false,
        background: new Map(),
        ...(overrides?.disabled_skills.length && listedSkills
          ? {
              configuredSkills: {
                allowlist: listedSkills.filter((name) => !overrides.disabled_skills.includes(name)),
                denied: overrides.disabled_skills.map((name) => `Skill(${name})`),
                source: 'sdk_options_and_permission_rules' as const,
              },
            }
          : {}),
      };
    } catch (error) {
      end();
      abort.abort();
      try {
        stream?.close();
      } catch {}
      if (!stream && !session.processes.length) throw error;
      for (const process of session.processes) if (!process.exit) process.child.stdin.end();
      const stop = await stoppedProcesses(session.processes, Date.now() + 10000);
      const failure = new SessionStartError(
        error instanceof Error ? error.message : String(error),
        stop,
      );
      if (error && typeof error === 'object' && 'code' in error)
        Object.assign(failure, { code: error.code });
      throw failure;
    } finally {
      clearTimeout(timer);
      abort.signal.removeEventListener('abort', onAbort);
    }
  }
  async resume(
    spec: SessionSpec,
    native_session_id: string,
    emit: AgentEventSink,
  ): Promise<SessionHandle> {
    validateSessionSpec(spec, this.report.version);
    if (spec.effort && !isClaudeEffort(spec.effort))
      throw new DomainError('unsupported_effort', `Claude has no ${spec.effort} effort level`);
    const handle: SessionHandle = {
      platform_session_id: spec.platform_session_id,
      native_session_id,
      adapter_version: this.report.version,
      device_id: spec.device_id,
      requested_model: spec.model,
      requested_effort: spec.effort,
      native_state_dir: spec.native_state_dir,
      native_title:
        spec.native_title || (!native_session_id && !spec.auto_title)
          ? nativeSessionTitle(spec)
          : undefined,
    };
    let sequence = 0;
    const session: ClaudeSession = {
      spec,
      emit: (event) =>
        emit({ key: String(++sequence), provider_sequence: sequence, ...event } as AgentEvent),
      started: false,
      extensionsApplied: false,
      authChecked: false,
      processes: [],
      ...(spec.auto_title && !native_session_id ? { autoTitle: {} } : {}),
      appTools: new Map(),
      state: 'idle',
    };
    const saved =
      !spec.native_fork &&
      spec.native_state_dir &&
      costFile(spec.native_state_dir, native_session_id);
    if (saved)
      try {
        const { total_cost_usd, tokens } = JSON.parse(readFileSync(saved, 'utf8'));
        if (typeof total_cost_usd === 'number')
          session.costBaseline = {
            native_session_id,
            total_cost_usd,
            ...(isTokenTotals(tokens) ? { tokens } : {}),
          };
      } catch {}
    else if (!spec.native_fork && spec.user_session)
      session.costBaseline = this.userCostBaselines.get(native_session_id);
    session.prepared = await this.prepareQuery(session, handle);
    this.sessions.set(handle, session);
    return handle;
  }
  async send(handle: SessionHandle, turn: UserTurn): Promise<DeliveryReceipt> {
    const session = this.sessions.get(handle);
    if (!session || session.state !== 'idle')
      return { turn_id: turn.turn_id, status: 'unsupported', reason: 'Session is not idle' };
    if (
      turn.confirmation_only &&
      (!turn.read_only || turn.compact || turn.attachments?.length || turn.skills?.length)
    )
      return {
        turn_id: turn.turn_id,
        status: 'unsupported',
        reason: 'Writer confirmation requires a read-only text turn',
      };
    session.state = 'running';
    if (session.autoTitle && !turn.compact && !turn.confirmation_only)
      session.autoTitle.input ??= turn.input;
    let timer: NodeJS.Timeout | undefined,
      left = session.spec.budget.wall_time_ms,
      since = Date.now();
    const expire = () => {
      session.state = 'unknown';
      current.abort.abort();
      if (session.prepared?.abort === current.abort) closeQuery(session, session.prepared);
      current.finish('failed', 'Claude turn deadline exceeded', undefined, 'turn_deadline');
    };
    const current: NonNullable<ClaudeSession['turn']> = {
      id: turn.turn_id,
      ...(turn.compact ? { compact: true as const } : {}),
      readOnly: turn.read_only === true,
      confirmation: turn.confirmation_only === true,
      permissions: new Map(),
      pauseClock: (paused) => {
        if (session.turn !== current) return;
        clearTimeout(timer);
        if (paused) left -= Date.now() - since;
        else {
          since = Date.now();
          timer = setTimeout(expire, left);
        }
      },
      abort: session.prepared?.abort ?? new AbortController(),
      sent: new Set(),
      unanswered: new Set(),
      finish: (status, error, native_type, error_code, resets_at) => {
        if (session.turn !== current) return;
        clearTimeout(timer);
        session.turn = undefined;
        for (const answer of current.permissions.values())
          answer('deny', undefined, undefined, true);
        if (session.state === 'running') session.state = 'idle';
        const usage = current.usage;
        if (usage)
          session.contextLimits = {
            window: usage.context_window,
            autoCompactAtTokens: current.autoCompactAtTokens,
          };
        if (usage)
          session.emit({
            turn_id: turn.turn_id,
            kind: 'usage.updated',
            ...(current.autoCompactAtTokens !== undefined
              ? { auto_compact_at_tokens: current.autoCompactAtTokens }
              : {}),
            ...(usage.tokensCarried ? {} : usage.tokens),
            context_tokens: usage.context_tokens,
            ...(usage.context_window !== undefined ? { context_window: usage.context_window } : {}),
            ...(current.context ? { context_breakdown: current.context } : {}),
            ...(usage.carried
              ? { cost_source: 'unknown' as const }
              : { cost_usd: usage.cost_usd, cost_source: 'estimated' as const }),
            native_type,
          });
        session.emit({
          turn_id: turn.turn_id,
          kind: 'turn.completed',
          ...(current.historyEnd ? { native_history_end: current.historyEnd } : {}),
          status,
          error,
          error_code,
          resets_at,
          native_type,
        });
      },
    };
    session.turn = current;
    timer = setTimeout(expire, left);
    void (async () => {
      try {
        const prepared =
          session.prepared ?? (await this.prepareQuery(session, handle, current.abort));
        if (session.turn !== current) {
          prepared.abort.abort();
          closeQuery(session, prepared);
          return;
        }
        session.prepared = prepared;
        const uuid = prepared.push(
          userContent(
            turn.compact
              ? { ...turn, input: turn.input ? `/compact ${turn.input}` : '/compact' }
              : turn,
          ),
        );
        prepared.historyMessage = { uuid };
        current.historyEnd = uuid;
        prepared.sent.add(uuid);
        current.sent.add(uuid);
        current.unanswered.add(uuid);
        if (!prepared.reading) {
          prepared.reading = true;
          void this.read(session, handle, prepared);
        }
      } catch (error) {
        if (session.state === 'running')
          session.emit({
            kind: 'runtime.disconnected',
            reason: `Claude runtime start failed: ${error instanceof Error ? error.message : String(error)}`,
          });
        current.finish(
          'failed',
          error instanceof Error ? error.message : String(error),
          undefined,
          error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
            ? error.code
            : undefined,
        );
      }
    })();
    return { turn_id: turn.turn_id, status: turn.confirmation_only ? 'queued' : 'delivered' };
  }
  async steer(handle: SessionHandle, turn: UserTurn): Promise<DeliveryReceipt> {
    const session = this.sessions.get(handle);
    const prepared = session?.prepared;
    if (turn.confirmation_only || session?.turn?.confirmation)
      return {
        turn_id: turn.turn_id,
        status: 'queued',
        reason: 'Cannot steer a writer confirmation',
      };
    if (!session?.turn || !prepared || session.turn.abort !== prepared.abort)
      return {
        turn_id: turn.turn_id,
        status: 'queued',
        reason: 'No Claude turn is running in a live query',
      };
    if (session.turn.interrupted)
      return { turn_id: turn.turn_id, status: 'queued', reason: 'The Claude turn is interrupting' };
    const uuid = prepared.push(userContent(turn));
    prepared.sent.add(uuid);
    session.turn.sent.add(uuid);
    session.turn.unanswered.add(uuid);
    session.turn.release = undefined;
    return { turn_id: turn.turn_id, status: 'delivered' };
  }
  async interrupt(handle: SessionHandle): Promise<Receipt> {
    const session = this.sessions.get(handle);
    const prepared = session?.prepared;
    const current = session?.turn;
    if (!current || !prepared?.reading || current.abort !== prepared.abort)
      return { ok: false, reason: 'No Claude turn is running in a live query' };
    current.interrupted = true;
    let receipt: { cancelled?: string[] } | undefined;
    try {
      receipt = await (
        prepared.stream as unknown as {
          interrupt(request: {
            cancelQueued: boolean;
          }): Promise<{ cancelled?: string[] } | undefined>;
        }
      ).interrupt({ cancelQueued: true });
    } catch (error) {
      current.interrupted = false;
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    for (const uuid of [...prepared.discard(), ...(receipt?.cancelled ?? [])])
      current.unanswered.delete(uuid);
    if (!current.unanswered.size) current.finish('interrupted');
    return { ok: true };
  }
  async setPermissionMode(
    handle: SessionHandle,
    mode: NonNullable<SessionSpec['permission_mode']>,
  ): Promise<Receipt> {
    const session = this.sessions.get(handle);
    if (!session) return { ok: false, reason: 'Unknown Claude session' };
    try {
      await session.prepared?.stream.setPermissionMode(NATIVE_PERMISSION_MODES[mode]);
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    session.spec = { ...session.spec, permission_mode: mode };
    return { ok: true };
  }
  async setFastMode(handle: SessionHandle, fast: boolean): Promise<Receipt> {
    const session = this.sessions.get(handle);
    if (!session) return { ok: false, reason: 'Unknown Claude session' };
    try {
      await session.prepared?.stream.applyFlagSettings({ fastMode: fast });
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    session.spec = { ...session.spec, fast: fast ? true : undefined };
    return { ok: true };
  }
  async setUltracode(handle: SessionHandle, ultracode: boolean): Promise<Receipt> {
    const session = this.sessions.get(handle);
    if (!session) return { ok: false, reason: 'Unknown Claude session' };
    try {
      await session.prepared?.stream.applyFlagSettings({ ultracode });
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    session.spec = { ...session.spec, ultracode: ultracode ? true : undefined };
    return { ok: true };
  }
  setTurnReadOnly(handle: SessionHandle, readOnly: boolean): void {
    const turn = this.sessions.get(handle)?.turn;
    if (turn && !turn.confirmation) turn.readOnly = readOnly;
  }
  async setModel(
    handle: SessionHandle,
    model: string,
    effort: EffortLevel | undefined,
    fast?: boolean,
  ): Promise<Receipt> {
    const session = this.sessions.get(handle);
    if (!session) return { ok: false, reason: 'Unknown Claude session' };
    if (effort && !isClaudeEffort(effort))
      return { ok: false, reason: `Claude has no ${effort} effort level` };
    const prepared = session.prepared;
    let modelApplied = false;
    try {
      await prepared?.stream.setModel(model);
      modelApplied = !!prepared;
      await prepared?.stream.applyFlagSettings({
        effortLevel: effort ?? null,
        ...(fast !== undefined ? { fastMode: fast } : {}),
        ...(session.spec.ultracode ? { ultracode: true } : {}),
      });
    } catch (error) {
      if (modelApplied && prepared)
        try {
          await prepared.stream.setModel(session.spec.model);
          const previousEffort = session.spec.effort;
          await prepared.stream.applyFlagSettings({
            effortLevel: previousEffort && isClaudeEffort(previousEffort) ? previousEffort : null,
            ...(fast !== undefined ? { fastMode: session.spec.fast === true } : {}),
            ...(session.spec.ultracode ? { ultracode: true } : {}),
          });
        } catch {
          const current = session.turn;
          prepared.abort.abort();
          closeQuery(session, prepared);
          if (current?.abort === prepared.abort)
            current.finish('failed', 'Claude model settings could not be restored');
        }
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    session.spec = {
      ...session.spec,
      model,
      effort,
      ...(fast !== undefined ? { fast: fast ? (true as const) : undefined } : {}),
    };
    handle.requested_model = model;
    handle.requested_effort = effort;
    delete handle.reported_model;
    session.contextLimits = undefined;
    return { ok: true };
  }
  private async read(
    session: ClaudeSession,
    handle: SessionHandle,
    prepared: ClaudeQuery,
  ): Promise<void> {
    const spec = session.spec;
    const { stream } = prepared;
    const active = () =>
      session.prepared === prepared && session.turn?.abort === prepared.abort
        ? session.turn
        : undefined;
    const streamed = new Set<string>();
    let answering: string[] | undefined;
    const drawings = new Map<
      number,
      { tool_call_id: string; received_bytes: number; emitted_at: number }
    >();
    const appCalls = new Set<string>();
    const artifactCalls = new Set<string>();
    const needsYouCalls = new Set<string>();
    let contextTokens: number | undefined;
    let contextReportedFor: string | undefined;
    let readingLimits = false;
    let rateLimit: SDKRateLimitInfo | undefined;
    let rateLimitError = false;
    const emitBackground = () =>
      session.emit({
        ...(active() ? { turn_id: active()!.id } : {}),
        kind: 'background.changed',
        tasks: [...prepared.background.values()],
      });
    const advanceTotals = (message: SDKResultMessage) => {
      const models = Object.values(message.modelUsage ?? {});
      const carried = prepared.resumed && prepared.cost === undefined;
      const before = prepared.cost ?? 0;
      const cost =
        message.total_cost_usd >= before ? message.total_cost_usd - before : message.total_cost_usd;
      prepared.cost = message.total_cost_usd;
      const totals = models.reduce<TokenTotals>(
        (sum, model) => ({
          input_tokens:
            sum.input_tokens +
            model.inputTokens +
            model.cacheReadInputTokens +
            model.cacheCreationInputTokens,
          cached_input_tokens: sum.cached_input_tokens + model.cacheReadInputTokens,
          cache_write_input_tokens: sum.cache_write_input_tokens + model.cacheCreationInputTokens,
          output_tokens: sum.output_tokens + model.outputTokens,
        }),
        { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0 },
      );
      const tokensCarried = prepared.resumed && prepared.tokens === undefined;
      const keys = Object.keys(totals) as (keyof TokenTotals)[];
      const since = keys.some((key) => totals[key] < (prepared.tokens?.[key] ?? 0))
        ? undefined
        : prepared.tokens;
      prepared.tokens = totals;
      session.costBaseline = {
        native_session_id: handle.native_session_id,
        total_cost_usd: message.total_cost_usd,
        tokens: totals,
      };
      const saved =
        spec.native_state_dir && costFile(spec.native_state_dir, handle.native_session_id);
      if (saved)
        try {
          writeFileSync(
            saved,
            JSON.stringify({ total_cost_usd: message.total_cost_usd, tokens: totals }),
            { mode: 0o600 },
          );
        } catch (error) {
          console.warn(
            'Claude query total was not saved:',
            error instanceof Error ? error.message : String(error),
          );
        }
      else if (spec.user_session)
        this.userCostBaselines.set(handle.native_session_id, session.costBaseline);
      const tokens = { ...totals };
      for (const key of keys) tokens[key] -= since?.[key] ?? 0;
      return { models, carried, cost, tokens, tokensCarried };
    };
    try {
      for await (const message of stream) {
        if (session.prepared !== prepared) break;
        const current = active();
        if ('fast_mode_state' in message && message.fast_mode_state !== undefined) {
          const reason =
            'fast_mode_disabled_reason' in message ? message.fast_mode_disabled_reason : undefined;
          const seen = `${message.fast_mode_state}:${reason ?? ''}`;
          if (seen !== session.fastModeSeen) {
            session.fastModeSeen = seen;
            session.emit({
              kind: 'fast_mode.changed',
              state: message.fast_mode_state,
              ...(reason ? { reason } : {}),
            });
          }
        }
        const used = message.type === 'result' ? advanceTotals(message) : undefined;
        if (message.type === 'system' && message.subtype === 'background_tasks_changed') {
          const live = message.tasks.filter((task) => !task.ambient);
          const changed =
            live.length !== prepared.background.size ||
            live.some((task) => !prepared.background.has(task.task_id));
          prepared.background = new Map<string, BackgroundTask>(
            live.map((task) => [
              task.task_id,
              prepared.background.get(task.task_id) ?? {
                id: task.task_id,
                kind:
                  task.task_type === 'local_bash'
                    ? 'shell'
                    : task.task_type === 'local_agent'
                      ? 'agent'
                      : 'other',
                description: task.description,
                started_at: Date.now(),
              },
            ]),
          );
          if (changed) emitBackground();
        }
        if (message.type === 'system' && message.subtype === 'task_started' && !message.ambient)
          session.emit({
            ...(current ? { turn_id: current.id } : {}),
            kind: 'task.started',
            task: {
              id: message.task_id,
              kind:
                message.task_type === 'local_agent'
                  ? 'agent'
                  : message.task_type === 'local_bash'
                    ? 'shell'
                    : message.task_type === 'local_workflow'
                      ? 'workflow'
                      : 'other',
              ...(message.tool_use_id ? { tool_call_id: message.tool_use_id } : {}),
              ...(message.parent_task_id ? { parent_task_id: message.parent_task_id } : {}),
              ...(message.spawn_depth === undefined ? {} : { depth: message.spawn_depth }),
              description: message.description,
              ...(message.subagent_type ? { agent_type: message.subagent_type } : {}),
              background: message.is_backgrounded === true,
              started_at: Date.now(),
            },
          });
        if (message.type === 'system' && message.subtype === 'task_progress')
          session.emit({
            ...(current ? { turn_id: current.id } : {}),
            kind: 'task.progress',
            task_id: message.task_id,
            usage: {
              tokens: message.usage.total_tokens,
              tool_uses: message.usage.tool_uses,
              duration_ms: message.usage.duration_ms,
            },
            ...(message.last_tool_name ? { last_tool: message.last_tool_name } : {}),
            ...(message.summary ? { summary: message.summary } : {}),
          });
        if (message.type === 'system' && message.subtype === 'task_notification')
          session.emit({
            ...(current ? { turn_id: current.id } : {}),
            kind: 'task.ended',
            task_id: message.task_id,
            state: message.status,
            ...(message.summary ? { summary: message.summary } : {}),
            ...(message.usage
              ? {
                  usage: {
                    tokens: message.usage.total_tokens,
                    tool_uses: message.usage.tool_uses,
                    duration_ms: message.usage.duration_ms,
                  },
                }
              : {}),
            ...(message.output_file ? { output_file: message.output_file } : {}),
          });
        if (message.type === 'rate_limit_event') {
          rateLimit = message.rate_limit_info;
          if (
            rateLimit.rateLimitType &&
            (rateLimit.status === 'rejected' || rateLimit.utilization !== undefined)
          )
            session.emit({
              kind: 'quota.updated',
              native_type: message.type,
              windows: [
                {
                  window: rateLimit.rateLimitType,
                  used_percent:
                    rateLimit.status === 'rejected' ? 100 : rateLimit.utilization! * 100,
                  ...(rateLimit.resetsAt === undefined
                    ? {}
                    : { resets_at: rateLimit.resetsAt * 1000 }),
                },
              ],
            });
        }
        if (
          message.type === 'assistant' ||
          message.type === 'stream_event' ||
          message.type === 'result'
        ) {
          const echoed =
            message.user_message_uuids ??
            (message.user_message_uuid ? [message.user_message_uuid] : []);
          if (echoed.length) answering = echoed;
        }
        const answered = answering;
        if (message.type === 'result') answering = undefined;
        if (!current) continue;
        if (message.type === 'system' && message.subtype === 'api_retry') {
          const reason =
            message.error_status === 429
              ? ('rate_limit' as const)
              : message.error_status === 529 || message.error_status === 503
                ? ('overloaded' as const)
                : message.error_status === null
                  ? ('network' as const)
                  : undefined;
          if (reason)
            session.emit({
              turn_id: current.id,
              kind: 'turn.retrying',
              attempt: message.attempt,
              retry_at: Date.now() + message.retry_delay_ms,
              reason,
              native_type: message.subtype,
            });
        }
        if (
          message.type === 'system' &&
          message.subtype === 'status' &&
          message.status === 'compacting'
        )
          session.emit({
            turn_id: current.id,
            kind: 'context.compacting',
            trigger: current.compact ? 'manual' : 'auto',
            native_type: message.subtype,
          });
        if (
          ['assistant', 'stream_event', 'user', 'result'].includes(message.type) &&
          answered?.some((uuid) => prepared.sent.has(uuid)) &&
          !answered.some((uuid) => current.sent.has(uuid))
        )
          continue;
        let historyBefore: string | undefined;
        if (
          (message.type === 'assistant' || message.type === 'user') &&
          !message.parent_tool_use_id &&
          message.uuid !== undefined
        ) {
          historyBefore =
            prepared.historyMessage?.uuid === message.uuid
              ? prepared.historyMessage.before
              : prepared.historyMessage?.uuid;
          prepared.historyMessage = { uuid: message.uuid, before: historyBefore };
          current.historyEnd = message.uuid;
        }
        if (message.type === 'assistant' || message.type === 'stream_event')
          current.release = undefined;
        if (message.type === 'system' && message.subtype === 'init') {
          handle.native_session_id = message.session_id;
          session.spec.native_fork = undefined;
          const reportedModel =
            typeof message.model === 'string' && message.model.trim() ? message.model : undefined;
          const modelChanged = handle.reported_model !== reportedModel;
          handle.reported_model = reportedModel;
          session.mcpServers = message.mcp_servers.map(({ name, status }) => ({
            name,
            state: (status === 'needs-auth' ? 'needs_sign_in' : status) as McpServerStatus['state'],
          }));
          session.appTools = message.capabilities?.includes('mcp_tool_ui_meta_v1')
            ? await stream.mcpServerStatus().then(appTools, (error: unknown) => {
                console.warn(
                  'Claude MCP app interfaces were not read:',
                  error instanceof Error ? error.message : String(error),
                );
                return new Map();
              })
            : new Map();
          if (!session.started || modelChanged) {
            session.started = true;
            session.emit({
              turn_id: current.id,
              kind: 'session.started',
              native_session_id: handle.native_session_id,
              requested_model: handle.requested_model,
              reported_model: handle.reported_model,
              native_type: message.type,
              native: {
                type: message.type,
                subtype: message.subtype,
                tools: message.tools,
                mcp_servers: message.mcp_servers.map(({ name, status }) => ({ name, status })),
              },
            });
          }
          if (!session.extensionsApplied) {
            const overrides = prepared.overrides;
            const read = await (async () => {
              const plugins = overrides ? await stream.reloadPlugins() : undefined;
              const servers = overrides ? await stream.mcpServerStatus() : message.mcp_servers;
              const callable = overrides
                ? ((
                    await stream.getContextUsage({ detail: 'summary' })
                  ).skills?.skillFrontmatter.map((skill) => skill.name) ?? [])
                : message.skills;
              return { plugins, servers, callable };
            })().catch((error: unknown) => {
              console.warn(
                'Claude loaded extensions were not read:',
                error instanceof Error ? error.message : String(error),
              );
              return undefined;
            });
            if (!read || active() !== current) continue;
            const { plugins, servers, callable } = read;
            session.extensionsApplied = true;
            session.emit({
              turn_id: current.id,
              kind: 'extensions.applied',
              mode: overrides ? 'inherit' : 'none',
              disabled: {
                mcp_servers: deniedMcpServers(spec, overrides?.disabled_mcp_servers ?? []),
                plugins: overrides?.disabled_plugins ?? [],
                skills: overrides?.disabled_skills ?? [],
                apps: overrides?.disable_apps ?? true,
                hooks: overrides?.disable_hooks ?? true,
              },
              ...(prepared.configuredSkills
                ? { configured_skills: prepared.configuredSkills }
                : {}),
              loaded: {
                mcp_servers: servers
                  .filter((server) => server.status === 'connected')
                  .map((server) => server.name),
                plugins:
                  plugins?.plugins.flatMap((plugin) => (plugin.source ? [plugin.source] : [])) ??
                  [],
                skills: callable,
                apps: servers.some(
                  (server) =>
                    server.status === 'connected' &&
                    (server.source === 'claudeai' ||
                      ('scope' in server && server.scope === 'claudeai')),
                ),
                hooks: !!overrides && !overrides.disable_hooks,
              },
              ...(overrides && !overrides.disable_hooks
                ? {
                    not_applied: [
                      {
                        item: 'hooks',
                        reason:
                          'SDK exposes no inherited hook status; loaded.hooks reports whether hooks are allowed',
                      },
                    ],
                  }
                : {}),
            });
          }
        }
        if (message.type === 'system' && message.subtype === 'compact_boundary') {
          current.historyEnd = message.uuid;
          session.emit({
            turn_id: current.id,
            kind: 'context.compacted',
            trigger: message.compact_metadata.trigger,
            pre_tokens: message.compact_metadata.pre_tokens,
            native_type: message.subtype,
          });
        }
        if (
          message.type === 'system' &&
          ['hook_started', 'hook_progress', 'hook_response'].includes(message.subtype)
        )
          session.emit({
            turn_id: current.id,
            kind: 'native',
            native_type: message.subtype,
            native: tracePayload(message),
          });
        if (message.type === 'assistant' && message.error === 'rate_limit') rateLimitError = true;
        if (message.type === 'assistant' && !message.parent_tool_use_id)
          current.assistantError = message.error;
        if (
          current.confirmation &&
          message.type === 'assistant' &&
          message.parent_tool_use_id === null &&
          message.session_id === handle.native_session_id &&
          answered?.length === 1 &&
          answered.every((uuid) => current.sent.has(uuid))
        ) {
          if (!current.confirmationStarted) {
            current.confirmationStarted = true;
            session.emit({ turn_id: current.id, kind: 'turn.started', native_type: 'assistant' });
          }
          const blocks = (current.confirmationBlocks ??= new Set());
          if (blocks.size < 12 && !blocks.has(message.uuid)) {
            blocks.add(message.uuid);
            for (const content of message.message.content) {
              if (content.type !== 'text' || !content.text) continue;
              current.confirmationMessage ??= message.message.id;
              if (current.confirmationMessage !== message.message.id)
                current.confirmationAmbiguous = true;
              const text = current.confirmationText ?? '';
              current.confirmationText =
                text + content.text.slice(0, Math.max(0, 161 - text.length));
            }
          }
          if (blocks.size >= 12 || message.error || message.resume_reason)
            current.confirmationAmbiguous = true;
        }
        if (message.type === 'assistant' && !message.parent_tool_use_id && message.message.usage) {
          contextTokens =
            message.message.usage.input_tokens +
            (message.message.usage.cache_read_input_tokens ?? 0) +
            (message.message.usage.cache_creation_input_tokens ?? 0);
          if (message.message.id !== contextReportedFor) {
            contextReportedFor = message.message.id;
            const turn = current;
            const report = () => {
              const limits = session.contextLimits;
              session.emit({
                turn_id: turn.id,
                kind: 'usage.updated',
                ...(limits?.autoCompactAtTokens !== undefined
                  ? { auto_compact_at_tokens: limits.autoCompactAtTokens }
                  : {}),
                context_tokens: contextTokens!,
                ...(limits?.window !== undefined ? { context_window: limits.window } : {}),
                cost_source: 'unknown',
                native_type: 'assistant',
              });
            };
            if (session.contextLimits) report();
            else if (!readingLimits) {
              readingLimits = true;
              void stream
                .getContextUsage({ detail: 'summary' })
                .then(
                  (context) => ({
                    window: context.rawMaxTokens,
                    autoCompactAtTokens: context.isAutoCompactEnabled
                      ? context.autoCompactThreshold
                      : undefined,
                  }),
                  (error: unknown) => {
                    console.warn(
                      'Claude context window was not read:',
                      error instanceof Error ? error.message : String(error),
                    );
                    return {};
                  },
                )
                .then((limits) => {
                  readingLimits = false;
                  session.contextLimits ??= limits;
                  if (active() === turn) report();
                });
            }
          }
        }
        if (message.type === 'stream_event' && message.parent_tool_use_id === null) {
          if (message.event.type === 'message_start') {
            streamed.add(message.event.message.id);
            drawings.clear();
          } else if (message.event.type === 'content_block_start') {
            const block = message.event.content_block;
            if (block.type === 'tool_use' && block.name === 'mcp__pantheon__draw')
              drawings.set(message.event.index, {
                tool_call_id: block.id,
                received_bytes: 0,
                emitted_at: -Infinity,
              });
          } else if (message.event.type === 'content_block_stop')
            drawings.delete(message.event.index);
          else if (
            message.event.type === 'content_block_delta' &&
            message.event.delta.type === 'input_json_delta'
          ) {
            const drawing = drawings.get(message.event.index);
            if (drawing) {
              drawing.received_bytes += Buffer.byteLength(message.event.delta.partial_json);
              const now = Date.now();
              if (now - drawing.emitted_at >= 250) {
                drawing.emitted_at = now;
                session.emit({
                  turn_id: current.id,
                  kind: 'visual.drawing',
                  tool_call_id: drawing.tool_call_id,
                  received_bytes: drawing.received_bytes,
                  native_type: message.type,
                });
              }
            }
          } else if (
            message.event.type === 'content_block_delta' &&
            message.event.delta.type === 'text_delta'
          )
            session.emit({
              turn_id: current.id,
              kind: 'message.delta',
              text: message.event.delta.text,
              native_type: message.type,
            });
        }
        if (message.type === 'assistant')
          for (const content of message.message.content)
            if (content.type === 'text') {
              if (!message.parent_tool_use_id && !streamed.has(message.message.id))
                session.emit({
                  turn_id: current.id,
                  kind: 'message.delta',
                  text: content.text,
                  native_type: message.type,
                });
            } else if (content.type === 'thinking') {
              if (!message.parent_tool_use_id && content.thinking.trim())
                session.emit({
                  turn_id: current.id,
                  kind: 'reasoning',
                  text: content.thinking,
                  native_type: message.type,
                });
            } else if (content.type === 'tool_use') {
              const app = session.appTools.get(content.name);
              if (app) appCalls.add(content.id);
              if (content.name === 'Artifact') artifactCalls.add(content.id);
              if (content.name === 'mcp__pantheon__needs_you') needsYouCalls.add(content.id);
              session.emit({
                turn_id: current.id,
                kind: 'tool.started',
                ...(historyBefore ? { native_history_before: historyBefore } : {}),
                tool_call_id: content.id,
                name: content.name,
                input:
                  content.name === 'review.finding' ? content.input : tracePayload(content.input),
                ...(app ? { app: { server: app.server, resource_uri: app.resource_uri } } : {}),
                ...(message.parent_tool_use_id
                  ? { parent_tool_use_id: message.parent_tool_use_id }
                  : {}),
                native_type: message.type,
              });
            }
        if (message.type === 'user' && Array.isArray(message.message.content))
          for (const content of message.message.content)
            if (content.type === 'tool_result') {
              const app_result = appCalls.delete(content.tool_use_id)
                ? appResult(content, message.tool_use_result)
                : undefined;
              const artifact = artifactCalls.delete(content.tool_use_id)
                ? publishedArtifact(message.tool_use_result)
                : undefined;
              const images = Array.isArray(content.content)
                ? content.content.flatMap((block) =>
                    block.type === 'image' &&
                    block.source.type === 'base64' &&
                    block.source.data.length <= imageLimit
                      ? [{ mime: block.source.media_type, data: block.source.data }]
                      : [],
                  )
                : [];
              session.emit({
                turn_id: current.id,
                kind: 'tool.completed',
                tool_call_id: content.tool_use_id,
                ok: !content.is_error,
                output: tracePayload(
                  { content: content.content },
                  needsYouCalls.delete(content.tool_use_id) ? needsYouLimit : undefined,
                ),
                ...(app_result ? { app_result } : {}),
                ...(images.length ? { images } : {}),
                ...(artifact ? { artifact } : {}),
                ...(message.parent_tool_use_id
                  ? { parent_tool_use_id: message.parent_tool_use_id }
                  : {}),
                native_type: message.type,
              });
            }
        if (message.type === 'result') {
          const { models, carried, cost, tokens, tokensCarried } = used!;
          const usage = (current.usage ??= {
            tokens: {
              input_tokens: 0,
              cached_input_tokens: 0,
              cache_write_input_tokens: 0,
              output_tokens: 0,
            },
            tokensCarried: false,
            cost_usd: 0,
            carried: false,
          });
          for (const key of Object.keys(tokens) as (keyof TokenTotals)[])
            usage.tokens[key] += tokens[key];
          if (tokensCarried) usage.tokensCarried = true;
          if (carried) usage.carried = true;
          else usage.cost_usd += cost;
          usage.context_tokens = contextTokens;
          usage.context_window = models.length === 1 ? models[0]!.contextWindow : undefined;
          const echoed =
            message.user_message_uuids ??
            (message.user_message_uuid ? [message.user_message_uuid] : []);
          if (echoed.some((uuid) => current.unanswered.has(uuid)))
            for (const uuid of echoed) current.unanswered.delete(uuid);
          else current.unanswered.clear();
          const assistantError = current.assistantError;
          current.assistantError = undefined;
          const end = () => {
            const failed = message.subtype !== 'success' || message.is_error;
            if (
              current.confirmation &&
              !current.interrupted &&
              !failed &&
              !current.confirmationAmbiguous &&
              message.subtype === 'success' &&
              message.session_id === handle.native_session_id &&
              !message.resume_reason &&
              echoed.length === 1 &&
              echoed.every((uuid) => current.sent.has(uuid)) &&
              current.confirmationText &&
              current.confirmationText.length <= 160 &&
              message.result === current.confirmationText
            )
              session.emit({
                turn_id: current.id,
                kind: 'writer_handoff.reply_text',
                text: current.confirmationText,
              });
            const usageLimit =
              failed &&
              !current.interrupted &&
              (rateLimit?.status === 'rejected' || rateLimitError);
            contextTokens = undefined;
            streamed.clear();
            current.finish(
              current.interrupted ? 'interrupted' : failed ? 'failed' : 'completed',
              failed && !current.interrupted
                ? claudeResultFailure(message, assistantError, usageLimit)
                : undefined,
              message.type,
              usageLimit ? 'usage_limit' : undefined,
              usageLimit && rateLimit?.resetsAt !== undefined
                ? rateLimit.resetsAt * 1000
                : undefined,
            );
            rateLimit = undefined;
            rateLimitError = false;
            const description = session.autoTitle?.input;
            if (description !== undefined) {
              session.autoTitle = undefined;
              void readTitle(session, stream, description);
            }
          };
          const queued = (message.queued_turn_count ?? 0) > 0 || current.unanswered.size > 0;
          if (!current.interrupted && (queued || prepared.background.size > 0)) {
            current.release = queued ? undefined : end;
            continue;
          }
          let context: Awaited<ReturnType<ClaudeQuery['stream']['getContextUsage']>> | undefined;
          try {
            context = await prepared.stream.getContextUsage({ detail: 'summary' });
          } catch (error) {
            console.warn(
              'Claude context breakdown was not read:',
              error instanceof Error ? error.message : String(error),
            );
          }
          if (context) {
            usage.context_window = context.rawMaxTokens;
            current.autoCompactAtTokens = context.isAutoCompactEnabled
              ? context.autoCompactThreshold
              : undefined;
          }
          if (
            context &&
            Array.isArray(context.categories) &&
            Array.isArray(context.memoryFiles) &&
            Array.isArray(context.mcpTools) &&
            Array.isArray(context.agents)
          )
            current.context = {
              categories: context.categories.flatMap(({ id, tokens, kind }) =>
                id === undefined ? [] : [{ id, tokens, kind }],
              ),
              memory_files: context.memoryFiles.map(({ path, tokens }) => ({ path, tokens })),
              mcp_tools: context.mcpTools.map(({ name, serverName, tokens, isLoaded }) => ({
                name,
                server: serverName,
                tokens,
                loaded: isLoaded ?? true,
              })),
              agents: context.agents.map(({ agentType, source, tokens }) => ({
                type: agentType,
                source,
                tokens,
              })),
            };
          if (!current.interrupted && current.unanswered.size > 0) {
            current.release = undefined;
            continue;
          }
          end();
        }
      }
      if (active())
        session.emit({
          kind: 'runtime.disconnected',
          reason: 'Claude runtime stream ended without a result',
        });
      active()?.finish('failed', 'Claude runtime stream ended without a result');
    } catch (error) {
      if (!prepared.abort.signal.aborted && session.prepared === prepared)
        session.emit({
          kind: 'runtime.disconnected',
          reason: `Claude runtime stream failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      active()?.finish(
        'failed',
        `Claude runtime stream failed: ${error instanceof Error ? error.message : String(error)}`,
        undefined,
        error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code
          : undefined,
      );
    } finally {
      if (prepared.background.size) {
        prepared.background.clear();
        emitBackground();
      }
      closeQuery(session, prepared);
    }
  }
  async stopBackground(handle: SessionHandle, taskId: string): Promise<void> {
    const session = this.sessions.get(handle);
    const prepared = session?.prepared;
    if (!session || !prepared?.background.has(taskId))
      throw new Error('No Claude background task with this id is running');
    await prepared.stream.stopTask(taskId);
    const current = session.turn;
    if (
      current?.abort === prepared.abort &&
      current.unanswered.size === 0 &&
      [...prepared.background.keys()].every((id) => id === taskId)
    )
      current.release?.();
  }
  async inspect(handle: SessionHandle): Promise<NativeStatus> {
    return {
      state: this.sessions.get(handle)?.state ?? 'unknown',
      native_session_id: handle.native_session_id,
      process_identity: this.sessions.has(handle) ? handle.process_identity : undefined,
      observed_at: new Date().toISOString(),
    };
  }
  async answerPermission(
    handle: SessionHandle,
    request_id: string,
    decision: PermissionDecision,
    answers?: Record<string, string>,
    reason?: string,
  ): Promise<Receipt> {
    const session = this.sessions.get(handle),
      answer = session?.turn?.permissions.get(request_id);
    if (answer) {
      answer(decision, answers, reason);
      return { ok: true };
    }
    if (session)
      return {
        ok: false,
        reason: 'No pending permission request with this id',
        unknown_request: true,
      };
    return { ok: false, reason: 'No permission requests are raised by this adapter' };
  }
  async cancel(handle: SessionHandle, deadline: number): Promise<CancelReceipt> {
    const session = this.sessions.get(handle);
    if (session) {
      session.state = 'unknown';
      const prepared = session.prepared;
      const stopping = stoppedProcesses(session.processes, deadline);
      if (prepared) {
        prepared.abort.abort();
        closeQuery(session, prepared);
      }
      const current = session.turn;
      current?.abort.abort();
      current?.finish('interrupted');
      const receipt = await stopping;
      session.state = receipt.stopped ? 'exited' : 'unknown';
      return receipt;
    }
    return {
      stopped: false,
      deadline,
      finished_at: new Date().toISOString(),
      evidence: { method: 'none', members: [] },
      reason: 'Unknown handle',
    };
  }
  async close(handle: SessionHandle, deadline: number): Promise<CancelReceipt> {
    return this.cancel(handle, deadline);
  }
}
