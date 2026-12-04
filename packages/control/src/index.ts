import { advanceDeliveryInbox, projectDeliveryInbox } from './delivery-inbox.js';
import { advanceDeliveryCoordinator, projectDeliveryCoordinator } from './delivery-coordinator.js';
import { projectDeliveryBrief } from './delivery-brief.js';
import { projectReviewExperiments } from './review-experiment.js';
import { projectReviewStrategyEvidence } from './review-strategy-evidence.js';
import { projectReviewStrategyAdoptions } from './review-strategy-adoption.js';
import { reviewStrategyProviderConfig } from './review-strategy-provider.js';
import { advanceDeliveryDispatches, projectDeliveryDispatches } from './delivery-dispatch.js';
import { deliveryHandoffCandidates } from './delivery-handoff.js';
import { advanceDeliveryHandoffs } from './delivery-handoff.js';
import { advanceDeliveryWatches } from './delivery-watch.js';
import { queueCoordinatorTurn, queueHandoffTurn } from './session.js';
import { deliveryRead, projectDeliveries } from './delivery.js';
import { permissionRules } from './approvals.js';
import { projectBranches, projectDefaultsRead } from './project.js';
import { prepareStalePrune, workspaceStale } from './workspace-stale.js';
import {
  memoryRead,
  memoryItem,
  memoryGraph,
  memoryTurn,
  memorySessionTurns,
  memoryRecent,
} from './memory-catalog.js';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import {
  hash,
  DomainError,
  requireThat,
  type Principal,
  type NeedsYouItem,
  type Session,
  type SessionComment,
  type SessionHandle,
  type HarnessAdapter,
  type Project,
  type ExtensionInventory,
  type ProcessIdentity,
  type Review,
  type Role,
  type RuntimeModel,
} from '@pantheon/domain';
import {
  commandSchema,
  inputSchemas,
  ZodError,
  PROTOCOL_VERSION,
  USER_PRINCIPAL_ID,
  type CommandType,
  type DeviceListItem,
  type RangeReviewSummary,
  type UserConfig,
  type WorkflowPolicyView,
  type querySchemas,
} from '@pantheon/protocol';
import { Store, ArtifactFiles } from '@pantheon/store';
import { realTarget } from '@pantheon/adapters';
import {
  inside,
  projectAccess,
  sessionPrincipal,
  sessionAction,
  purposeSessionTools,
  botToolNames,
  mainAgentToolGroups,
  userOnly,
  revision,
  type ControlContext,
  type Handler,
} from './context.js';
import { personalCommand } from './personal-scope.js';
import { handlers, preparers } from './commands.js';
import type { VisualDrawReceipt } from './visual.js';
import { tick } from './scheduler.js';
import { personalAgentFolder, stopTurn } from './session.js';
import { recover, reconcile } from './recovery.js';
import { snapshot, snapshotAccess } from './snapshot.js';
import { projectRead } from './project-facts.js';
import {
  repoLog,
  repoCommitDiff,
  repoCompare,
  repoCommitAfter,
  repoBlame,
  repoFileHistory,
} from './repo-history.js';
import {
  isRepoWrite,
  prepareRepoWrite,
  recoverDiscardBackups,
  repoWorkingDiff,
} from './repo-write.js';
import { projectOverlap } from './project-overlap.js';
import { sessionThread } from './session-thread.js';
import { projectStatusRead } from './project-status.js';
import { projectUsageDaily, projectUsageRead } from './usage-report.js';
import { inheritedPolicy, ownParams, workflowPolicy } from './workflow-policy.js';
import { projectReviewMetrics, reviewExecutionReader, reviewTimeReader } from './review.js';
import { projectBaselineRead, projectFactsRead } from './baseline.js';
import { environmentChecks } from './environment-check.js';
import { landingFind, landingRead } from './branch-landing.js';
import { changesRead } from './changes.js';
import { projectLandingsRead, projectLandingsCompare } from './project-landings.js';
import { projectPlanHistory, projectPlanView } from './project-plan.js';
import { projectResident } from './resident.js';
import { projectBots, recordBotCall } from './bots.js';
import { projectChannel, wakeInboxBots } from './channel.js';
import { listSignals, recordDaemonError } from './signals.js';
import { projectRoutines } from './routines.js';
import { projectSettingProposals } from './setting-proposal.js';
import {
  changeStoryDiff,
  changeStoryList,
  isPreparedChangeStory,
  prepareChangeStory,
} from './change-story.js';
import { projectIntroRead } from './project-intro.js';
import { filesList, filesRead, sessionToolImage, symbolsSearch } from './workspace-files.js';
import { prepareRollback, readTurnDiff } from './checkpoint.js';
import { addAttachment } from './workbench-turn-spec.js';
import {
  filesSearch,
  projectTimeline,
  sessionPreflight,
  sessionToolActivity,
} from './workbench-session-views.js';
import { projectGatesHistory, sessionGates, sessionGatesHistory } from './workbench-gate-runs.js';
import { projectHead, readSessionDiff } from './workbench-worktree-reads.js';
import {
  isPreparedSessionCommand,
  prepareSessionCommand,
  prepareSessionModels,
} from './workbench-session-create.js';
import { prefetchMergeReads } from './workbench-merge.js';
import { prefetchWorktreeReads, sessionList } from './workbench-session-list.js';
import { sessionTasks } from './session-tasks.js';
import {
  projectHeatmap,
  projectTrace,
  sessionTrace,
  sessionStepDiff,
  projectCollab,
  traceProjects,
  traceTime,
  projectTraceStats,
} from './trace-view.js';
import type { TraceIndex } from './trace-index.js';
import { SessionSearch } from './session-search.js';
import { recoverWorkspaceProvisioning, stopWorkspaceProvisioning } from './provisioning.js';
import { needsYou } from './needs-you.js';
import { projectsSummary, summaryProjects } from './projects-summary.js';
import { projectBrief } from './project-brief.js';
import { decisionsForUser } from './decisions-for-user.js';
import { personalKeyList } from './personal-keys.js';
import type { ProtectionPaths } from './protection.js';
import { readProcess } from './process.js';
import { stopChildProcesses } from './child-processes.js';
import {
  reconnectRuntime,
  refreshRuntimeStatus,
  runtimeStatus,
  stopRuntimeRetries,
} from './runtime-status.js';
import {
  mcpAppResource,
  mcpAppToolCall,
  mcpStatus,
  reconnectMcp,
  sessionMcpServers,
} from './mcp-status.js';
import { connectionsStatus } from './connections-status.js';
import { localCommand, type LocalCommand } from './local-command.js';
import type { TurnSummarizer } from './session-recap.js';
import {
  githubItems,
  githubPullDetail,
  prepareGithubReferences,
  preparePullRequest,
} from './github.js';
import { prepareRuntimeConfig } from './runtime-config.js';
import { readAppSettings } from './app-settings.js';
import { listDevices, refreshDevices, reprobeDevice, sshHosts } from './devices.js';
import { backendList, readUserConfig } from './user-config.js';
import { onDevice, pullRemoteWorkspace } from './remote-workspace.js';
import { importCandidates, importableSessions } from './import-candidates.js';
import { Terminals, type TerminalSpawn, type TerminalFrame } from './terminals.js';
import { BrowserRelay } from './browser.js';

export {
  Terminals,
  type TerminalSpawn,
  type TerminalPty,
  type TerminalFrame,
} from './terminals.js';

export {
  protectionList,
  plannerProtectionList,
  reviewerProtectionList,
  assertManagedLocation,
  type ProtectionPaths,
  type ProtectionEntry,
} from './protection.js';
export { runGit } from './git.js';
export {
  PERSONAL_QUERIES,
  PERSONAL_COMMANDS,
  OUTSIDE_PERSONAL_SCOPE,
  personalQuery,
} from './personal-scope.js';
export { TraceIndex } from './trace-index.js';
export { RUNTIME_EVENT_KINDS } from './runtime-findings.js';
export { runtimeConfig } from './user-config.js';
export { startEnvironmentCheck } from './environment-check.js';

function unionInventory(a: ExtensionInventory, b: ExtensionInventory): ExtensionInventory {
  const merge = <T extends { enabled: boolean }>(items: T[], key: (item: T) => string): T[] => {
    const byKey = new Map<string, T>();
    for (const item of items) {
      const seen = byKey.get(key(item));
      byKey.set(key(item), seen ? { ...seen, enabled: seen.enabled || item.enabled } : item);
    }
    return [...byKey.values()];
  };
  const hooks = new Map(
    [...a.hooks, ...b.hooks].map((hook) => [`${hook.event}\0${hook.plugin ?? ''}`, hook]),
  );
  const reported = [a.hooks_enabled, b.hooks_enabled];
  return {
    runtime: a.runtime,
    mcp_servers: merge([...a.mcp_servers, ...b.mcp_servers], (server) => server.name),
    plugins: merge([...a.plugins, ...b.plugins], (plugin) => plugin.id),
    skills: merge([...a.skills, ...b.skills], (skill) => skill.id),
    apps: a.apps || b.apps,
    connectors: merge([...a.connectors, ...b.connectors], (connector) => connector.name),
    ...(a.connectors_error || b.connectors_error ? { connectors_error: true } : {}),
    hooks: [...hooks.values()],
    ...(reported.includes(true)
      ? { hooks_enabled: true }
      : reported.every((value) => value === false)
        ? { hooks_enabled: false }
        : {}),
  };
}

export interface ControlOptions {
  terminalSpawn?: TerminalSpawn;
  workspaceRoot?: string;
  formerWorkspaceRoots?: string[];
  protectionPaths?: Omit<ProtectionPaths, 'workspacePath' | 'sourceRepo' | 'otherWorkspaces'>;
  readProcess?: (pid: number) => ProcessIdentity | undefined;
  issueSessionCredential?: (
    sessionId: string,
    role: Role,
  ) => { token_file: string; daemon_url: string };
  revokeSessionCredential?: (sessionId: string) => void;
  issuePersonalKey?: (keyId: string) => { token_file: string; digest: string };
  revokePersonalKey?: (keyId: string) => void;
  restorePersonalKey?: (keyId: string, digest: string) => void;
  discardPersonalKey?: (keyId: string) => void;
  personalKeyFile?: (keyId: string) => { token_file: string; daemon_url: string };
  trace?: TraceIndex;
  userConfigDir?: string;
  createRuntimeAdapter?: (
    runtime: string,
    config: NonNullable<UserConfig['runtimes']>[string],
  ) => Promise<HarnessAdapter | undefined>;
  turnWallTimeMs?: number;
  mcpEntry?: string;
  appRoot?: string;
  localCommand?: LocalCommand;
  turnSummarizer?: TurnSummarizer;
  deviceLink?: (ssh: string) => {
    transport: string[];
    gitUrl: (path: string) => string;
    withSocket: (
      localSocket: string,
      deviceSocket: string,
    ) => { transport: string[]; socket: string };
  };
}

export class Control extends EventEmitter {
  readonly adapters: Map<string, HarnessAdapter>;
  readonly handles = new Map<string, SessionHandle>();
  readonly browser = new BrowserRelay();
  private announcedTrace = 0;
  private readonly repoWrites = new Map<string, Promise<unknown>>();
  private runtimeConfigChanges: Promise<unknown> = Promise.resolve();
  private readonly ctx: ControlContext;
  private readonly search: SessionSearch;
  private readonly terminals: Terminals;
  constructor(
    readonly store: Store,
    readonly files: ArtifactFiles,
    adapters: HarnessAdapter[],
    readonly failpoint: (name: string) => void = () => {},
    options: ControlOptions = {},
  ) {
    super();
    this.terminals = new Terminals(store, options.terminalSpawn);
    const workspaceRoot =
      options.workspaceRoot === undefined ? undefined : realTarget(options.workspaceRoot);
    const managedWorkspaceRoots =
      workspaceRoot === undefined
        ? []
        : [
            ...new Set([
              workspaceRoot,
              ...(options.formerWorkspaceRoots ?? []).map((root) => realTarget(root)),
            ]),
          ];
    for (const root of managedWorkspaceRoots) {
      requireThat(
        !inside(realTarget(path.dirname(files.directory)), root) &&
          (store.file === ':memory:' || !inside(realTarget(path.dirname(store.file)), root)),
        'scope_violation',
        'Workspace root cannot be inside the data directory',
      );
    }
    files.failpoint = failpoint;
    this.adapters = new Map(adapters.map((a) => [a.name, a]));
    this.ctx = {
      store,
      files,
      dataDirectory: path.dirname(files.directory),
      reviewStrategyProvider: reviewStrategyProviderConfig(
        process.env.PANTHEON_RSI_PUBLIC_KEY
          ? [
              ...managedWorkspaceRoots,
              ...store.list<Project>('projects').flatMap((project) => project.roots),
            ]
          : [],
      ),
      workspaceRoot,
      managedWorkspaceRoots,
      protectionPaths: options.protectionPaths,
      trace: options.trace,
      userConfigDir: options.userConfigDir,
      turnWallTimeMs: options.turnWallTimeMs,
      mcpEntry: options.mcpEntry,
      appRoot: options.appRoot,
      readProcess: options.readProcess ?? readProcess,
      issueSessionCredential: options.issueSessionCredential,
      revokeSessionCredential: options.revokeSessionCredential,
      issuePersonalKey: options.issuePersonalKey,
      revokePersonalKey: options.revokePersonalKey,
      restorePersonalKey: options.restorePersonalKey,
      discardPersonalKey: options.discardPersonalKey,
      personalKeyFile: options.personalKeyFile,
      adapters: this.adapters,
      createRuntimeAdapter: options.createRuntimeAdapter,
      handles: this.handles,
      completions: new Set<Promise<void>>(),
      cancelling: new Map<string, Promise<void>>(),
      endTurns: new Map<string, (error?: string) => string | undefined>(),
      idleConversations: new Map<string, number>(),
      runtimeStatus: new Map(),
      runtimeModels: new Map(),
      devices: new Map(),
      deviceLink: options.deviceLink,
      toolRelays: new Map(),
      localCommand: options.localCommand ?? localCommand,
      turnSummarizer: options.turnSummarizer,
      failpoint,
      busy: false,
      closing: false,
      runtimeChange: <T>(work: () => Promise<T>) => {
        const next = this.runtimeConfigChanges.then(work, work);
        this.runtimeConfigChanges = next;
        return next;
      },
      changed: () => {
        this.terminals.reapSessions();
        this.emit('events', this.store.cursor());
      },
      diagnostic: (error) => this.emit('diagnostic', error),
    };
    this.on('diagnostic', (error) => recordDaemonError(this.ctx, error));
    this.search = new SessionSearch(store);
  }
  execute(principal: Principal, raw: unknown): unknown {
    const version = (raw as { protocol_version?: unknown } | null)?.protocol_version;
    if (version !== undefined && version !== PROTOCOL_VERSION)
      throw new DomainError(
        'protocol_mismatch',
        `command protocol ${JSON.stringify(version)}, daemon ${PROTOCOL_VERSION}`,
      );
    const command = commandSchema.parse(raw);
    const sessionChoice =
      command.type === 'session.create' ||
      command.type === 'session.setPermissionMode' ||
      command.type === 'session.setFastMode';
    if (principal.session_id && !sessionChoice) sessionAction(this.ctx, principal, command.type);
    requireThat(
      command.actor === principal.id,
      'permission_denied',
      'Actor must match authenticated principal',
    );
    personalCommand(principal, command);
    requireThat(
      Object.hasOwn(inputSchemas, command.type),
      'unsupported_command',
      `Not implemented: ${command.type}`,
    );
    const input = inputSchemas[command.type as CommandType].parse(command.input);
    command.input = input;
    const projectId = (input as { project_id?: unknown }).project_id;
    requireThat(
      typeof projectId !== 'string' ||
        this.store.get<Project>('projects', projectId)?.kind !== 'personal',
      'invalid_input',
      "The personal agent's home takes no project commands",
    );
    if (sessionChoice) {
      const choice = input as { permission_mode?: Session['permission_mode']; fast?: boolean };
      requireThat(
        (principal.role === 'user' && !principal.session_id) ||
          (!['auto', 'full_access'].includes(choice.permission_mode ?? '') &&
            choice.fast !== true &&
            command.type !== 'session.setFastMode'),
        'unsupported_capability',
        'Only user can select elevated permission modes or fast mode',
      );
    }
    if (principal.session_id && sessionChoice) sessionAction(this.ctx, principal, command.type);
    const origin =
      command.from_session_id && principal.role === 'user' && !principal.session_id
        ? this.store.get<Session>('sessions', command.from_session_id)
        : undefined;
    if (command.type === 'browser.open')
      return this.browser.call(principal, 'open', { url: (input as { url: string }).url });
    if (command.type === 'browser.read' || command.type === 'browser.screenshot')
      return this.browser.call(principal, command.type === 'browser.read' ? 'read' : 'screenshot');
    if (command.type === 'browser.result') {
      userOnly(principal);
      return this.browser.answer(
        input as ReturnType<(typeof inputSchemas)['browser.result']['parse']>,
      );
    }
    const key = `${principal.id}:key:${command.idempotency_key}`,
      commandKey = `${principal.id}:command:${command.command_id}`;
    const { expires_at, ...holder } = principal;
    const digest = hash({
      principal: holder,
      type: command.type,
      input,
      expected_revision: command.expected_revision,
    });
    const liveMemoryRead = [
      'memory.get',
      'memory.context',
      'memory.search',
      'memory.related',
      'project.read',
    ].includes(command.type);
    const recordAsUser = () => {
      if (origin && !liveMemoryRead)
        this.store.event(
          'session.ran_as_user',
          origin,
          origin.project_id,
          { command_type: command.type },
          command.command_id,
        );
    };
    const receiptError = (result: unknown) => {
      if (command.type === 'visual.draw') {
        const receipt = result as VisualDrawReceipt;
        if (receipt.issues) return new ZodError(receipt.issues);
      }
      if (
        (command.type === 'approval.respond' || command.type === 'setting.proposal.respond') &&
        result &&
        typeof result === 'object' &&
        'error' in result &&
        'message' in result
      )
        return new DomainError(String(result.error), String(result.message));
    };
    const apply = (prepared?: Handler): unknown => {
      let result: unknown;
      let failure: Error | undefined;
      this.ctx.rollback = [];
      try {
        result = this.store.transaction(() => {
          for (const k of liveMemoryRead ? [] : [key, commandKey]) {
            const previous = this.store.receipt(k);
            if (previous) {
              requireThat(
                previous.input_hash === digest,
                'conflict',
                'Command key reused for different input',
              );
              failure = receiptError(previous.receipt);
              return previous.receipt;
            }
          }
          const handler = prepared ?? handlers[command.type as CommandType];
          if (!handler)
            throw new DomainError('unsupported_command', `Not implemented: ${command.type}`);
          const receipt = handler(this.ctx, principal, command);
          if (!liveMemoryRead) {
            this.store.remember(key, digest, receipt);
            this.store.remember(commandKey, digest, receipt);
          }
          failure = receiptError(receipt);
          if (!failure) {
            recordAsUser();
            recordBotCall(this.ctx, principal, command, receipt);
          }
          this.failpoint('before_transaction_commit');
          return receipt;
        });
      } catch (error) {
        const undoFailures: unknown[] = [];
        for (const undo of this.ctx.rollback.reverse()) {
          try {
            undo();
          } catch (undoFailure) {
            undoFailures.push(undoFailure);
            this.ctx.diagnostic(undoFailure);
          }
        }
        if (undoFailures.length && error instanceof Error && error.cause === undefined)
          error.cause = new AggregateError(undoFailures, 'Undoing the failed command failed');
        throw error;
      } finally {
        this.ctx.rollback = undefined;
      }
      this.failpoint('after_commit_before_send');
      this.ctx.changed();
      if (failure) throw failure;
      return result;
    };
    const applyPrepared = (): unknown =>
      isPreparedSessionCommand(command.type) &&
      ![key, commandKey].some((k) => this.store.receipt(k))
        ? prepareSessionCommand(this.ctx, principal, command).then(apply)
        : apply();
    if (
      command.type === 'terminal.open' ||
      command.type === 'terminal.write' ||
      command.type === 'terminal.resize' ||
      command.type === 'terminal.close'
    ) {
      userOnly(principal);
      revision(this.ctx, command);
      if ([key, commandKey].some((k) => this.store.receipt(k))) return apply();
      if (command.type === 'terminal.open')
        return this.terminals.prepare().then(() =>
          apply(() => {
            const receipt = this.terminals.open(
              input as ReturnType<(typeof inputSchemas)['terminal.open']['parse']>,
            );
            this.ctx.rollback?.push(() => this.terminals.close(receipt.terminal_id));
            return receipt;
          }),
        );
      return apply(() => {
        const { terminal_id } = input as { terminal_id: string };
        if (command.type === 'terminal.write')
          this.terminals.write(
            terminal_id,
            (input as ReturnType<(typeof inputSchemas)['terminal.write']['parse']>).data,
          );
        else if (command.type === 'terminal.resize') {
          const { cols, rows } = input as ReturnType<
            (typeof inputSchemas)['terminal.resize']['parse']
          >;
          this.terminals.resize(terminal_id, cols, rows);
        } else this.terminals.close(terminal_id);
        return { terminal_id };
      });
    }
    if (command.type === 'github.pr.create') {
      if ([key, commandKey].some((k) => this.store.receipt(k))) return apply();
      return preparePullRequest(
        this.ctx,
        principal,
        command,
        input as ReturnType<(typeof inputSchemas)['github.pr.create']['parse']>,
      ).then(apply);
    }
    if (command.type === 'session.rollback' || command.type === 'workspace.prune_stale') {
      if ([key, commandKey].some((k) => this.store.receipt(k))) return apply();
      const prepared = (command.type === 'session.rollback' ? prepareRollback : prepareStalePrune)(
        this.ctx,
        principal,
        command,
      );
      return prepared instanceof Promise ? prepared.then(apply) : apply(prepared);
    }
    if (isRepoWrite(command)) {
      const { project_id } = command.input;
      const write = async () => {
        userOnly(principal);
        projectAccess(this.ctx, principal, project_id, command.type);
        if ([key, commandKey].some((k) => this.store.receipt(k))) return apply();
        revision(this.ctx, command);
        return apply(await prepareRepoWrite(this.ctx, principal, command));
      };
      const next = (this.repoWrites.get(project_id) ?? Promise.resolve()).then(write, write);
      this.repoWrites.set(project_id, next);
      return next.finally(() => {
        if (this.repoWrites.get(project_id) === next) this.repoWrites.delete(project_id);
      });
    }
    if (isPreparedChangeStory(command.type)) {
      if ([key, commandKey].some((k) => this.store.receipt(k))) return apply();
      return prepareChangeStory(this.ctx, principal, command).then(apply);
    }
    const prepare = preparers[command.type as CommandType];
    if (prepare) {
      if ([key, commandKey].some((k) => this.store.receipt(k))) return apply();
      const prepared = prepare(this.ctx, principal, command);
      return prepared instanceof Promise ? prepared.then(apply) : apply(prepared);
    }
    if (command.type === 'session.reconnect') {
      if ([key, commandKey].some((k) => this.store.receipt(k))) return apply();
      userOnly(principal);
      const { session_id } = input as ReturnType<
        (typeof inputSchemas)['session.reconnect']['parse']
      >;
      const session = this.store.must<Session>('sessions', session_id);
      requireThat(onDevice(session), 'invalid_state', `Session ${session_id} is not remote`);
      requireThat(
        session.remote_pull?.status === 'failed',
        'invalid_state',
        `The remote pull for session ${session_id} has not failed`,
      );
      const reconnect = pullRemoteWorkspace(this.ctx, session_id).then(
        () => apply(() => ({ session_id, succeeded: true })),
        (error: unknown) => {
          throw new DomainError(
            'remote_pull_failed',
            error instanceof Error ? error.message : String(error),
          );
        },
      );
      const tracked: Promise<void> = reconnect
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => this.ctx.completions.delete(tracked));
      this.ctx.completions.add(tracked);
      return reconnect;
    }
    if (command.type === 'runtime.reconnect' || command.type === 'mcp.reconnect') {
      if ([key, commandKey].some((k) => this.store.receipt(k))) return apply();
      const update = async () => {
        const result =
          command.type === 'runtime.reconnect'
            ? await reconnectRuntime(this.ctx, principal, (input as { runtime: string }).runtime)
            : await reconnectMcp(
                this.ctx,
                principal,
                input as ReturnType<(typeof inputSchemas)['mcp.reconnect']['parse']>,
              );
        return apply(() => result);
      };
      return this.ctx.runtimeChange(update);
    }
    if (command.type === 'mcp.app.tool_call') {
      if ([key, commandKey].some((k) => this.store.receipt(k))) return apply();
      return mcpAppToolCall(
        this.ctx,
        principal,
        input as ReturnType<(typeof inputSchemas)['mcp.app.tool_call']['parse']>,
      ).then((result) => apply(() => result));
    }
    if (command.type === 'runtime.config.set') {
      if ([key, commandKey].some((k) => this.store.receipt(k))) return apply();
      const update = () =>
        prepareRuntimeConfig(
          this.ctx,
          principal,
          command,
          input as ReturnType<(typeof inputSchemas)['runtime.config.set']['parse']>,
        ).then(apply);
      return this.ctx.runtimeChange(update);
    }
    const refs = (input as { refs?: { kind: string; number?: number }[] }).refs;
    if (
      refs?.some((ref) => ref.kind !== 'session') &&
      ![key, commandKey].some((k) => this.store.receipt(k))
    ) {
      const projectId =
        'project_id' in input
          ? (input.project_id as string)
          : this.store.must<Session>('sessions', (input as { session_id: string }).session_id)
              .project_id;
      projectAccess(this.ctx, principal, projectId, command.type);
      return prepareGithubReferences(this.ctx, projectId, refs).then(
        () =>
          prepareSessionModels(this.ctx, principal, command)?.then(applyPrepared) ??
          applyPrepared(),
      );
    }
    if (![key, commandKey].some((k) => this.store.receipt(k))) {
      const modelsChecked = prepareSessionModels(this.ctx, principal, command);
      if (modelsChecked) return modelsChecked.then(applyPrepared);
    }
    return applyPrepared();
  }
  snapshot(principal: Principal, projectId?: string): unknown {
    return snapshot(this.ctx, principal, projectId);
  }
  snapshotAccess(principal: Principal, projectId?: string): void {
    snapshotAccess(this.ctx, principal, projectId);
  }
  memoryRead(principal: Principal, projectId: string, options: Record<string, unknown> = {}) {
    return memoryRead(this.ctx, principal, projectId, options);
  }
  memoryItem(principal: Principal, projectId: string, memoryId: string) {
    return memoryItem(this.ctx, principal, projectId, memoryId);
  }
  memoryGraph(principal: Principal, input: unknown) {
    return memoryGraph(this.ctx, principal, input);
  }
  memoryTurn(principal: Principal, sessionId: string, turnId: string) {
    return memoryTurn(this.ctx, principal, sessionId, turnId);
  }
  memorySessionTurns(principal: Principal, sessionId: string) {
    return memorySessionTurns(this.ctx, principal, sessionId);
  }
  memoryRecent(principal: Principal, projectId: string, limit: number) {
    return memoryRecent(this.ctx, principal, projectId, limit);
  }
  projectRead(principal: Principal, projectId: string): unknown {
    return projectRead(this.ctx, principal, projectId);
  }
  projectOverlap(principal: Principal, projectId: string) {
    return projectOverlap(this.ctx, principal, projectId);
  }
  sessionThread(principal: Principal, sessionId: string) {
    return sessionThread(this.ctx, principal, sessionId);
  }
  projectUsageDaily(principal: Principal, projectId: string, days: number, timezone: string) {
    return projectUsageDaily(this.ctx, principal, projectId, days, timezone);
  }
  projectUsageRead(principal: Principal, projectId: string) {
    return projectUsageRead(this.ctx, principal, projectId);
  }
  workflowPolicy(principal: Principal, projectId: string): WorkflowPolicyView {
    projectAccess(this.ctx, principal, projectId, 'workflow.policy');
    this.ctx.store.must<Project>('projects', projectId);
    return {
      ...workflowPolicy(this.ctx, projectId),
      overridden: ownParams(this.ctx, projectId),
      defaults: inheritedPolicy(this.ctx),
    };
  }
  projectReviewMetrics(principal: Principal, projectId: string) {
    return projectReviewMetrics(this.ctx, principal, projectId);
  }
  projectIntroRead(principal: Principal, projectId: string) {
    return projectIntroRead(this.ctx, principal, projectId);
  }
  projectBaselineRead(principal: Principal, projectId: string) {
    return projectBaselineRead(this.ctx, principal, projectId);
  }
  environmentChecks(
    principal: Principal,
    input: { project_id: string; baseline_id?: string; limit?: number },
  ) {
    return environmentChecks(this.ctx, principal, input);
  }
  landingRead(principal: Principal, landingId: string) {
    return landingRead(this.ctx, principal, landingId);
  }
  landingFind(principal: Principal, root: string, branch: string) {
    return landingFind(this.ctx, principal, root, branch);
  }
  projectFactsRead(principal: Principal, projectId: string) {
    return projectFactsRead(this.ctx, principal, projectId);
  }
  changeStoryList(principal: Principal, projectId: string) {
    return changeStoryList(this.ctx, principal, projectId);
  }
  changeStoryDiff(principal: Principal, storyId: string) {
    return changeStoryDiff(this.ctx, principal, storyId);
  }
  sessionSearch(
    principal: Principal,
    input: ReturnType<(typeof querySchemas)['session.search']['parse']>,
  ) {
    userOnly(principal);
    if (input.project_id) projectAccess(this.ctx, principal, input.project_id, 'session.search');
    return this.search.search(input);
  }
  sessionList(principal: Principal, projectId: string, readChanges: true | 'cached' = true) {
    return sessionList(this.ctx, principal, projectId, readChanges);
  }
  async prefetchWorktreeReads(principal: Principal, projectId?: string) {
    const projects = projectId
      ? [projectId]
      : summaryProjects(this.ctx, principal).map((project) => project.id);
    await Promise.all(
      projects.flatMap((id) => [
        prefetchWorktreeReads(this.ctx, principal, id),
        prefetchMergeReads(this.ctx, principal, id),
      ]),
    );
  }
  sessionDiff(principal: Principal, sessionId: string) {
    return readSessionDiff(this.ctx, principal, sessionId);
  }
  sessionTurnDiff(principal: Principal, sessionId: string, turnId: string) {
    return readTurnDiff(this.ctx, principal, sessionId, turnId);
  }
  sessionGates(principal: Principal, sessionId: string) {
    return sessionGates(this.ctx, principal, sessionId);
  }
  sessionGatesHistory(principal: Principal, sessionId: string, limit?: number) {
    return sessionGatesHistory(this.ctx, principal, sessionId, limit);
  }
  sessionTasks(principal: Principal, sessionId: string) {
    const session = this.ctx.store.must<Session>('sessions', sessionId);
    projectAccess(this.ctx, principal, session.project_id, 'project.read');
    return sessionTasks(this.ctx, sessionId);
  }
  projectGatesHistory(principal: Principal, projectId: string, limit?: number, since?: number) {
    return projectGatesHistory(this.ctx, principal, projectId, limit, since);
  }
  projectTimeline(principal: Principal, projectId: string, since?: string) {
    return projectTimeline(this.ctx, principal, projectId, since);
  }
  projectTrace(
    principal: Principal,
    projectId: string,
    from?: string,
    to?: string,
    bucketMs = 60_000,
  ) {
    return projectTrace(this.ctx, principal, projectId, from, to, bucketMs);
  }
  sessionTrace(principal: Principal, projectId: string, laneKey: string, turn?: string) {
    return sessionTrace(this.ctx, principal, projectId, laneKey, turn);
  }
  sessionStepDiff(principal: Principal, sessionId: string, turnId: string, spanId: string) {
    return sessionStepDiff(this.ctx, principal, sessionId, turnId, spanId);
  }
  projectCollab(principal: Principal, projectId: string, since: number, until: number) {
    return projectCollab(this.ctx, principal, projectId, since, until);
  }
  traceTime(principal: Principal, projectId: string, laneKey?: string, from?: string, to?: string) {
    return traceTime(this.ctx, principal, projectId, laneKey, from, to);
  }
  projectTraceStats(principal: Principal, projectId: string, since: number, until: number) {
    return projectTraceStats(this.ctx, principal, projectId, since, until);
  }
  projectHeatmap(principal: Principal, projectId: string, days: '7' | '30' | '90' | 'all') {
    return projectHeatmap(this.ctx, principal, projectId, days);
  }
  sessionPreflight(principal: Principal, sessionId: string) {
    return sessionPreflight(this.ctx, principal, sessionId);
  }
  sessionToolActivity(principal: Principal, sessionId: string) {
    return sessionToolActivity(this.ctx, principal, sessionId);
  }
  sessionComments(principal: Principal, sessionId: string) {
    const session = this.store.must<Session>('sessions', sessionId);
    projectAccess(this.ctx, principal, session.project_id, 'project.read');
    return this.store
      .list<SessionComment>('session_comments')
      .filter((comment) => comment.session_id === sessionId)
      .sort(
        (a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.created_at - b.created_at,
      );
  }
  sessionReviews(principal: Principal, sessionId: string) {
    const session = this.store.must<Session>('sessions', sessionId);
    projectAccess(this.ctx, principal, session.project_id, 'project.read');
    return this.store
      .list<Review>('reviews')
      .filter((review) => review.session_id === sessionId)
      .map(this.reviewView(session.project_id));
  }
  deliveryRead(principal: Principal, deliveryId: string) {
    return deliveryRead(this.ctx, principal, deliveryId);
  }
  deliveryHandoffCandidates(principal: Principal, deliveryId: string) {
    return deliveryHandoffCandidates(this.ctx, principal, deliveryId);
  }
  projectDeliveryCoordinator(principal: Principal, projectId: string) {
    return projectDeliveryCoordinator(this.ctx, principal, projectId);
  }
  projectDeliveryDispatches(principal: Principal, projectId: string) {
    return projectDeliveryDispatches(this.ctx, principal, projectId);
  }
  projectReviewExperiments(principal: Principal, projectId: string) {
    return projectReviewExperiments(this.ctx, principal, projectId);
  }
  projectReviewStrategyEvidence(principal: Principal, projectId: string) {
    return {
      ...projectReviewStrategyEvidence(this.ctx, principal, projectId),
      adoptions: projectReviewStrategyAdoptions(this.ctx, projectId),
    };
  }
  projectDeliveryInbox(principal: Principal, input: Parameters<typeof projectDeliveryInbox>[2]) {
    return projectDeliveryInbox(this.ctx, principal, input);
  }
  projectDeliveryBrief(principal: Principal, projectId: string) {
    return projectDeliveryBrief(this.ctx, principal, projectId);
  }
  projectDeliveries(principal: Principal, projectId: string) {
    return projectDeliveries(this.ctx, principal, projectId);
  }
  projectRangeReviews(principal: Principal, projectId: string): RangeReviewSummary[] {
    userOnly(principal);
    projectAccess(this.ctx, principal, projectId, 'project.read');
    this.store.must('projects', projectId);
    return this.store
      .statement(
        `SELECT id, json_extract(data,'$.refs.base') AS base, json_extract(data,'$.refs.head') AS head,
         json_extract(data,'$.range.to_sha') AS to_sha, json_extract(data,'$.runtimes') AS runtimes,
         (SELECT created_at FROM events WHERE aggregate_id=reviews.id AND kind='review.requested'
          ORDER BY sequence LIMIT 1) AS started_at FROM reviews
       WHERE json_extract(data,'$.project_id')=? AND json_type(data,'$.refs')='object'
         AND json_type(data,'$.range.to_sha')='text' AND json_extract(data,'$.session_id') IS NULL
       ORDER BY rowid DESC LIMIT 50`,
      )
      .all(projectId)
      .map((row) => ({
        id: String(row.id),
        base: String(row.base),
        head: String(row.head),
        to_sha: String(row.to_sha),
        runtimes: JSON.parse(String(row.runtimes)),
        started_at: typeof row.started_at === 'number' ? row.started_at : null,
      }));
  }
  reviewRead(principal: Principal, reviewId: string) {
    userOnly(principal);
    const review = this.store.must<Review>('reviews', reviewId);
    projectAccess(this.ctx, principal, review.project_id, 'project.read');
    return this.reviewView(review.project_id)(review);
  }
  private reviewView(projectId: string) {
    const executions = reviewExecutionReader(this.ctx, projectId),
      times = reviewTimeReader(this.ctx, projectId);
    return (review: Review) => ({ ...review, ...times(review), executions: executions(review) });
  }
  sessionPrincipal(principal: Principal) {
    const session = sessionPrincipal(this.ctx, principal, true);
    return {
      principal,
      review_id: session.review_id,
      baseline_id: session.baseline?.baseline_id,
      story_id: session.change_story?.story_id,
      allowed_tool_names: purposeSessionTools(session) ?? botToolNames(this.ctx, session),
      main_agent_tools: mainAgentToolGroups(this.ctx, session),
    };
  }
  needsYou(principal: Principal, projectId?: string): { items: NeedsYouItem[] } {
    return needsYou(this.ctx, principal, projectId);
  }
  projectsSummary(principal: Principal, readChanges: true | 'cached' = true) {
    return projectsSummary(this.ctx, principal, readChanges);
  }
  projectBrief(principal: Principal, projectId: string, since?: number) {
    return projectBrief(this.ctx, principal, projectId, since);
  }
  projectChanges(principal: Principal, projectId: string) {
    return changesRead(this.ctx, principal, projectId);
  }
  projectPlanHistory(principal: Principal, projectId: string, limit?: number) {
    return projectPlanHistory(this.ctx, principal, projectId, limit);
  }
  projectLandingsRead(
    principal: Principal,
    input: ReturnType<(typeof querySchemas)['project.landings.read']['parse']>,
  ) {
    return projectLandingsRead(this.ctx, principal, input);
  }
  projectStatusRead(
    principal: Principal,
    input: ReturnType<(typeof querySchemas)['project.status.read']['parse']>,
  ) {
    return projectStatusRead(this.ctx, principal, input);
  }
  projectLandingsCompare(
    principal: Principal,
    projectId: string,
    proposalId: string,
    count: number,
  ) {
    return projectLandingsCompare(this.ctx, principal, projectId, proposalId, count);
  }
  projectResident(principal: Principal, projectId: string) {
    return projectResident(this.ctx, principal, projectId);
  }
  projectBots(principal: Principal, projectId: string) {
    return projectBots(this.ctx, principal, projectId);
  }
  projectChannel(
    principal: Principal,
    input: ReturnType<(typeof querySchemas)['project.channel']['parse']>,
  ) {
    return projectChannel(this.ctx, principal, input);
  }
  projectSignals(principal: Principal, projectId: string) {
    projectAccess(this.ctx, principal, projectId, 'project.read');
    return listSignals(this.ctx, projectId);
  }
  appSignals(principal: Principal) {
    userOnly(principal);
    return listSignals(this.ctx);
  }
  projectRoutines(principal: Principal, projectId: string) {
    return projectRoutines(this.ctx, principal, projectId);
  }
  projectSettingProposals(principal: Principal, projectId: string) {
    return projectSettingProposals(this.ctx, principal, projectId);
  }
  projectPlan(principal: Principal, projectId: string) {
    return projectPlanView(this.ctx, principal, projectId);
  }
  decisionsForUser(principal: Principal, projectId: string, since?: number) {
    return decisionsForUser(this.ctx, principal, projectId, since);
  }
  personalKeyList(principal: Principal) {
    return personalKeyList(this.ctx, principal);
  }
  async extensionsInventory(
    principal: Principal,
    projectId: string,
    runtime: string,
  ): Promise<ExtensionInventory> {
    projectAccess(this.ctx, principal, projectId, 'project.read');
    const project = this.store.must<Project>('projects', projectId),
      adapter = this.adapters.get(runtime);
    requireThat(
      adapter?.inventory,
      'unsupported_capability',
      'Runtime does not support extension inventory',
    );
    const read = adapter.inventory.bind(adapter);
    const roots = project.roots.length ? project.roots : [personalAgentFolder(this.ctx)];
    const inventories = await Promise.all(roots.map((root) => read(root)));
    return inventories.reduce(unionInventory);
  }
  async runtimeModels(
    principal: Principal,
    projectId: string,
    runtime: string,
  ): Promise<RuntimeModel[]> {
    projectAccess(this.ctx, principal, projectId, 'project.read');
    const project = this.store.must<Project>('projects', projectId),
      adapter = this.adapters.get(runtime);
    requireThat(adapter?.models, 'unsupported_capability', 'Runtime does not list its models');
    const models = await adapter.models(project.roots[0] ?? personalAgentFolder(this.ctx));
    this.ctx.runtimeModels.set(`${project.id}:${runtime}`, models);
    return models;
  }
  permissionRules(principal: Principal, projectId: string) {
    return permissionRules(this.ctx, principal, projectId);
  }
  repoWorkingDiff(principal: Principal, projectId: string) {
    return repoWorkingDiff(this.ctx, principal, projectId);
  }
  repoLog(principal: Principal, input: ReturnType<(typeof querySchemas)['repo.log']['parse']>) {
    return repoLog(this.ctx, principal, input);
  }
  repoCommitDiff(principal: Principal, projectId: string, sha: string) {
    return repoCommitDiff(this.ctx, principal, projectId, sha);
  }
  repoCompare(principal: Principal, projectId: string, base: string, head: string) {
    return repoCompare(this.ctx, principal, projectId, base, head);
  }
  repoCommitAfter(
    principal: Principal,
    input: ReturnType<(typeof querySchemas)['repo.commit_after']['parse']>,
  ) {
    return repoCommitAfter(this.ctx, principal, input);
  }
  repoBlame(principal: Principal, input: ReturnType<(typeof querySchemas)['repo.blame']['parse']>) {
    return repoBlame(this.ctx, principal, input);
  }
  repoFileHistory(
    principal: Principal,
    input: ReturnType<(typeof querySchemas)['repo.file_history']['parse']>,
  ) {
    return repoFileHistory(this.ctx, principal, input);
  }
  projectBranches(principal: Principal, projectId: string, root?: string) {
    return projectBranches(this.ctx, principal, projectId, root);
  }
  workspaceStale(principal: Principal, projectId: string) {
    return workspaceStale(this.ctx, principal, projectId);
  }
  projectHead(principal: Principal, projectId: string) {
    return projectHead(this.ctx, principal, projectId);
  }
  runtimeStatus(principal: Principal, refresh = false) {
    userOnly(principal);
    return runtimeStatus(this.ctx, refresh);
  }
  mcpStatus(principal: Principal, input: ReturnType<(typeof querySchemas)['mcp.status']['parse']>) {
    return mcpStatus(this.ctx, principal, input);
  }
  sessionMcpServers(principal: Principal, sessionId: string) {
    return sessionMcpServers(this.ctx, principal, sessionId);
  }
  mcpAppResource(
    principal: Principal,
    input: ReturnType<(typeof querySchemas)['mcp.app.resource']['parse']>,
  ) {
    return mcpAppResource(this.ctx, principal, input);
  }
  githubItems(principal: Principal, projectId: string, kind: 'pr' | 'issue', assigned?: 'me') {
    return githubItems(this.ctx, principal, projectId, kind, assigned);
  }
  githubPullDetail(principal: Principal, projectId: string, number: number) {
    return githubPullDetail(this.ctx, principal, projectId, number);
  }
  connectionsStatus(principal: Principal, refresh = false) {
    return connectionsStatus(this.ctx, principal, refresh);
  }
  refreshRuntimeStatus(): Promise<void> {
    return refreshRuntimeStatus(this.ctx);
  }
  async listDevices(principal: Principal, refresh = false): Promise<DeviceListItem[]> {
    userOnly(principal);
    if (refresh) await refreshDevices(this.ctx);
    const configured = readUserConfig(this.ctx.userConfigDir).devices;
    const all = this.store.list<Session>('sessions'),
      opened = this.store.statement(
        "SELECT created_at FROM events WHERE aggregate_id=? AND project_id=? AND kind='session.opened' ORDER BY sequence DESC LIMIT 1",
      );
    const sessions = this.store.list<Project>('projects').flatMap((project) => {
      projectAccess(this.ctx, principal, project.id, 'project.read');
      return all
        .filter(
          (session) =>
            session.project_id === project.id &&
            (session.workspace_id || session.baseline || session.runtime_review) &&
            session.state !== 'closed' &&
            !session.outcome,
        )
        .map((session) => ({
          device_id: session.device_id ?? 'local',
          id: session.id,
          title: session.title ?? '',
          runtime: session.runtime,
          started_at: new Date(
            (opened.get(session.id, project.id)?.created_at as number | undefined) ?? 0,
          ).toISOString(),
        }));
    });
    return listDevices(this.ctx).map((device) => {
      const config = configured?.[device.id];
      return {
        ...device,
        ...(config && { config }),
        load: {
          active_sessions: sessions
            .filter((session) => session.device_id === device.id)
            .map(({ device_id: _device, ...session }) => session),
        },
      };
    });
  }
  refreshDevices(): Promise<void> {
    return refreshDevices(this.ctx);
  }
  async reprobeDevice(principal: Principal, id: string): Promise<DeviceListItem> {
    userOnly(principal);
    await reprobeDevice(this.ctx, id);
    return (await this.listDevices(principal)).find((device) => device.id === id)!;
  }
  sshHosts(principal: Principal) {
    userOnly(principal);
    return sshHosts(this.ctx);
  }
  appSettings(principal: Principal) {
    userOnly(principal);
    return readAppSettings(this.ctx);
  }
  projectDefaults(principal: Principal) {
    userOnly(principal);
    return projectDefaultsRead(this.ctx);
  }
  backendList(principal: Principal) {
    userOnly(principal);
    return backendList(this.ctx);
  }
  importCandidates(principal: Principal) {
    userOnly(principal);
    return importCandidates(this.ctx);
  }
  importableSessions(principal: Principal, projectId: string) {
    userOnly(principal);
    return importableSessions(this.ctx, projectId);
  }
  addAttachment(
    principal: Principal,
    projectId: string,
    name: string,
    mime: string,
    bytes: Uint8Array,
  ) {
    return addAttachment(this.ctx, principal, projectId, name, mime, bytes);
  }
  filesSearch(principal: Principal, projectId: string, sessionId: string | undefined, q: string) {
    return filesSearch(this.ctx, principal, projectId, sessionId, q);
  }
  filesList(principal: Principal, projectId: string, sessionId: string | undefined, path?: string) {
    return filesList(this.ctx, principal, projectId, sessionId, path);
  }
  filesRead(principal: Principal, projectId: string, sessionId: string | undefined, path: string) {
    return filesRead(this.ctx, principal, projectId, sessionId, path);
  }
  sessionToolImage(principal: Principal, sessionId: string, hash: string) {
    return sessionToolImage(this.ctx, principal, sessionId, hash);
  }
  symbolsSearch(principal: Principal, projectId: string, sessionId: string | undefined, q: string) {
    return symbolsSearch(this.ctx, principal, projectId, sessionId, q);
  }
  async recover(): Promise<void> {
    recoverDiscardBackups(this.ctx);
    recoverWorkspaceProvisioning(this.ctx);
    await recover(this.ctx);
    this.prefetchWorktreeReads({ id: USER_PRINCIPAL_ID, role: 'user' }).catch(this.ctx.diagnostic);
  }
  reconcile(): Promise<void> {
    return reconcile(this.ctx);
  }
  tick(): Promise<void> {
    return tick(this.ctx, async () => {
      await advanceDeliveryHandoffs(this.ctx, (offer, input) =>
        queueHandoffTurn(this.ctx, offer, input),
      );
      if (!this.ctx.closing) await advanceDeliveryWatches(this.ctx);
      if (!this.ctx.closing)
        await advanceDeliveryDispatches(this.ctx, (p, c) => this.execute(p, c));
      if (!this.ctx.closing) await advanceDeliveryInbox(this.ctx);
      if (!this.ctx.closing) this.ctx.store.transaction(() => wakeInboxBots(this.ctx));
      if (!this.ctx.closing)
        advanceDeliveryCoordinator(this.ctx, (session, input, batchId) =>
          queueCoordinatorTurn(this.ctx, session, input, batchId),
        );
    });
  }
  terminalSubscribe(
    principal: Principal,
    terminalId: string,
    subscriber: (frame: TerminalFrame) => void,
  ): () => void {
    userOnly(principal);
    return this.terminals.subscribe(terminalId, subscriber);
  }
  async traceScan(
    budgetMs: number,
  ): Promise<{ done_files: number; total_files: number } | undefined> {
    const trace = this.ctx.trace;
    if (!trace) return;
    const progress = await trace.scan(traceProjects(this.ctx), budgetMs);
    if (trace.revision !== this.announcedTrace) {
      this.announcedTrace = trace.revision;
      this.emit('trace', trace.revision);
    }
    return progress;
  }
  async shutdown(): Promise<void> {
    const ctx = this.ctx;
    ctx.closing = true;
    stopRuntimeRetries(ctx);
    this.terminals.shutdown();
    await this.search.close();
    stopWorkspaceProvisioning(ctx);
    stopChildProcesses(ctx);
    while (ctx.busy) await new Promise((resolve) => setTimeout(resolve, 10));
    await Promise.all([...ctx.handles.keys()].map((key) => stopTurn(ctx, key, 'daemon_shutdown')));
    await Promise.allSettled([...ctx.completions, ...this.repoWrites.values()]);
    for (const close of ctx.toolRelays.values()) close();
    ctx.toolRelays.clear();
  }
}
