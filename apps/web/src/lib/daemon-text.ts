import type { WorkbenchSession } from '@pantheon/protocol';
import { t } from '../i18n';
import { listText } from './list-text';
import { stampText } from './time-text';

export function listedTitle(row: Pick<WorkbenchSession, 'title' | 'baseline_started_at'>): string {
  if (row.title || row.baseline_started_at === undefined) return row.title;
  return t(
    { id: 'daemon.session.baselineTitle', defaultMessage: 'Baseline {time}' },
    { time: stampText(row.baseline_started_at) },
  );
}

export function fastModeText(state: 'off' | 'cooldown', reason?: string): string | null {
  if (state === 'cooldown')
    return t({
      id: 'daemon.fastMode.cooldown',
      defaultMessage: 'Cooling down; standard speed for now',
    });
  switch (reason) {
    case 'pending':
      return null;
    case 'free':
      return t({ id: 'daemon.fastMode.free', defaultMessage: 'Not available on the free plan' });
    case 'extra_usage_disabled':
      return t({
        id: 'daemon.fastMode.extraUsageDisabled',
        defaultMessage: 'Extra usage is off for this account',
      });
    case 'not_first_party':
      return t({
        id: 'daemon.fastMode.notFirstParty',
        defaultMessage: "Only on Anthropic's own API",
      });
    case 'model_not_allowed':
      return t({
        id: 'daemon.fastMode.modelNotAllowed',
        defaultMessage: 'This model has no fast mode',
      });
    case 'preference':
    case 'disabled_by_env':
    case 'sdk_opt_in_required':
      return t({
        id: 'daemon.fastMode.turnedOff',
        defaultMessage: 'Turned off in the Claude settings',
      });
    case 'network_error':
      return t({
        id: 'daemon.fastMode.networkError',
        defaultMessage: 'Could not check fast mode: network error',
      });
    default:
      return t({ id: 'daemon.fastMode.unavailable', defaultMessage: 'Fast mode is unavailable' });
  }
}

function knownReason(code: string): string | null {
  switch (code) {
    case 'daemon_restart':
      return t({
        id: 'data.reason.daemonRestart',
        defaultMessage: 'A daemon restart interrupted it',
      });
    case 'gate_required':
      return t({
        id: 'data.reason.gateRequired',
        defaultMessage: 'The gates have not passed on this commit',
      });
    case 'approval_not_pending':
      return t({
        id: 'data.reason.approvalNotPending',
        defaultMessage: 'This approval was already handled',
      });
    case 'gate_retry_unavailable':
      return t({
        id: 'data.reason.gateRetryUnavailable',
        defaultMessage:
          'The failed commands cannot be rerun alone: there are changes since the last gate run, or it had no failed command',
      });
    case 'revision_conflict':
      return t({
        id: 'data.reason.revisionConflict',
        defaultMessage: 'The item changed: its input or version no longer matches',
      });
    case 'permission_denied':
      return t({
        id: 'data.reason.permissionDenied',
        defaultMessage: "You don't have permission to answer this item",
      });
    case 'unsupported_command':
      return t({
        id: 'data.reason.unsupportedCommand',
        defaultMessage: "The backend doesn't support this command yet",
      });
    case 'unknown_route':
      return t({
        id: 'data.reason.unknownRoute',
        defaultMessage: 'The backend has no such endpoint',
      });
    case 'uncommitted_changes':
      return t({
        id: 'data.reason.uncommittedChanges',
        defaultMessage: 'The worktree has uncommitted changes that this merge does not commit',
      });
    case 'no_changes':
      return t({ id: 'data.reason.noChanges', defaultMessage: 'No commits to merge' });
    case 'scope_violation':
      return t({
        id: 'data.reason.scopeViolation',
        defaultMessage: 'Outside the project or a protected path',
      });
    case 'invalid_input':
      return t({ id: 'data.reason.invalidInput', defaultMessage: 'Invalid input' });
    case 'resource_busy':
      return t({
        id: 'data.reason.resourceBusy',
        defaultMessage: 'Held by other work',
      });
    case 'shared_paths':
      return t({
        id: 'data.reason.sharedPaths',
        defaultMessage: 'Other sessions changed these files too',
      });
    case 'bridge_unavailable':
      return t({
        id: 'data.reason.bridgeUnavailable',
        defaultMessage: 'Desktop bridge unavailable',
      });
    case 'ipc_failed':
      return t({
        id: 'data.reason.ipcFailed',
        defaultMessage: 'Could not reach the desktop process',
      });
    case 'permission_requested':
      return t({
        id: 'data.reason.permissionRequested',
        defaultMessage: 'The model is asking for permission',
      });
    case 'reconciliation_required':
      return t({
        id: 'data.reason.reconciliationRequired',
        defaultMessage: 'Stop not confirmed; needs reconciliation',
      });
    case 'session_failed':
      return t({ id: 'data.reason.sessionFailed', defaultMessage: 'Session failed' });
    case 'non_writer_write_detected':
      return t({
        id: 'data.reason.nonWriterWrite',
        defaultMessage: 'A read-only session wrote files',
      });
    case 'outside_worktree_write_detected':
      return t({
        id: 'data.reason.outsideWorktreeWrite',
        defaultMessage: 'A session wrote outside its worktree',
      });
    case 'merge_blocked':
      return t({ id: 'data.reason.mergeBlocked', defaultMessage: 'Merge blocked' });
    case 'permission_voided':
      return t({
        id: 'data.reason.permissionVoided',
        defaultMessage:
          'The request was voided when the session was interrupted; waiting for the session to ask again',
      });
    case 'answer_undelivered':
      return t({
        id: 'data.reason.answerUndelivered',
        defaultMessage: "The answer didn't reach the session",
      });
    case 'merge_stuck':
      return t({ id: 'data.reason.mergeStuck', defaultMessage: 'Merge stuck' });
    case 'workspace_read_failed':
      return t({
        id: 'data.reason.workspaceReadFailed',
        defaultMessage: "Couldn't read the worktree",
      });
    case 'workspace_reconciling':
      return t({
        id: 'data.reason.workspaceReconciling',
        defaultMessage: 'Workspace setup was interrupted; needs reconciliation',
      });
    case 'stop_unconfirmed':
      return t({
        id: 'data.reason.stopUnconfirmed',
        defaultMessage: 'The process never confirmed it stopped',
      });
    case 'termination_unconfirmed':
      return t({
        id: 'data.reason.terminationUnconfirmed',
        defaultMessage: "Can't confirm the old process has ended",
      });
    case 'usage_limit_reached':
    case 'usage_limit':
      return t({ id: 'data.reason.usageLimitReached', defaultMessage: 'Usage limit reached' });
    case 'session_turn_stalled':
      return t({
        id: 'data.reason.sessionTurnStalled',
        defaultMessage: 'No progress for 10 minutes',
      });
    case 'background_task_long':
      return t({
        id: 'data.reason.backgroundTaskLong',
        defaultMessage: 'A background task has run for 30 minutes',
      });
    case 'project_budget_history_incomplete':
      return t({
        id: 'project.watch.budgetIncomplete',
        defaultMessage:
          'Budget history is incomplete. Clear and re-enable the project budget to start a new accounting period.',
      });
    case 'delivery_attention':
      return t({ id: 'project.watch.attention', defaultMessage: 'Delivery update' });
    case 'project_budget_exhausted':
    case 'project_over_budget':
      return t({
        id: 'data.reason.projectOverBudget',
        defaultMessage: 'The project used up its token budget',
      });
    case 'setting_proposed':
      return t({
        id: 'data.reason.settingProposed',
        defaultMessage: 'The main agent proposes a settings change',
      });
    case 'milestone_accept':
      return t({
        id: 'data.reason.milestoneAccept',
        defaultMessage: 'Milestone waiting for your acceptance',
      });
    case 'artifact_commit_missing':
      return t({
        id: 'data.reason.artifactCommitMissing',
        defaultMessage: 'The session recorded no commit to merge',
      });
    case 'clone_dirty':
      return t({
        id: 'data.reason.cloneDirty',
        defaultMessage: 'The worktree has uncommitted changes',
      });
    case 'detached_head':
      return t({
        id: 'data.reason.detachedHead',
        defaultMessage: 'The source repository is not on a branch',
      });
    case 'gate_failed':
      return t({ id: 'data.reason.gateFailed', defaultMessage: 'Merge gates failed' });
    case 'local_changes':
      return t({
        id: 'data.reason.localChanges',
        defaultMessage: 'The source repository has local changes that would be overwritten',
      });
    case 'rebase_conflict':
      return t({
        id: 'data.reason.rebaseConflict',
        defaultMessage: 'Conflicts rebasing onto the source branch',
      });
    case 'rebase_interrupted':
      return t({
        id: 'data.reason.rebaseInterrupted',
        defaultMessage: 'The worktree has an unfinished rebase',
      });
    case 'conflict':
      return t({ id: 'data.reason.conflict', defaultMessage: 'Changes conflict' });
    case 'source_dirty':
      return t({
        id: 'data.reason.sourceDirty',
        defaultMessage: 'The source repository has uncommitted changes',
      });
    case 'source_detached':
      return t({
        id: 'data.reason.sourceDetached',
        defaultMessage: 'The source repository is not on a branch',
      });
    case 'target_branch_changed':
      return t({
        id: 'data.reason.targetBranchChanged',
        defaultMessage: 'The source repository is on another branch than the session started from',
      });
    case 'workspace_owned':
      return t({
        id: 'data.reason.workspaceOwned',
        defaultMessage: 'Another operation is using the worktree',
      });
    case 'merge_commits':
      return t({
        id: 'data.reason.mergeCommits',
        defaultMessage:
          'The worktree has merge commits; a rebase would drop the changes made in the merges themselves',
      });
    case 'protected_paths':
      return t({
        id: 'data.reason.protectedPaths',
        defaultMessage: 'Changes touch protected agent configuration files',
      });
    case 'gate_files_changed':
      return t({
        id: 'data.reason.gateFilesChanged',
        defaultMessage: 'Changes touch files that protect the gate',
      });
    case 'dependency_folder_skipped':
      return t({
        id: 'data.reason.dependencyFolderSkipped',
        defaultMessage: 'A dependency folder was skipped and not copied into the worktree',
      });
    case 'source_metadata_unsupported':
      return t({
        id: 'data.reason.sourceMetadataUnsupported',
        defaultMessage: "The source repository's .git is not a folder",
      });
    case 'root_in_use':
      return t({
        id: 'data.reason.rootInUse',
        defaultMessage: 'The folder still has session work that is not merged',
      });
    case 'committer_unknown':
      return t({
        id: 'data.reason.committerUnknown',
        defaultMessage: 'No Git committer identity set (user.name / user.email)',
      });
    case 'invalid_state':
      return t({
        id: 'data.reason.invalidState',
        defaultMessage: "Can't do this in the current state",
      });
    case 'invalid_workspace':
      return t({ id: 'data.reason.invalidWorkspace', defaultMessage: 'Workspace unavailable' });
    case 'daemon_unavailable':
      return t({ id: 'data.reason.daemonUnavailable', defaultMessage: 'Daemon unavailable' });
    case 'command_timeout':
      return t({
        id: 'data.reason.commandTimeout',
        defaultMessage: 'The command is still running in the background; trust the board',
      });
    case 'query_timeout':
      return t({
        id: 'data.reason.queryTimeout',
        defaultMessage: 'The daemon is slow to answer; still loading',
      });
    case 'daemon_busy':
      return t({ id: 'data.reason.daemonBusy', defaultMessage: 'The daemon is busy; retrying' });
    case 'billing_channel_mismatch':
      return t({
        id: 'data.reason.billingChannelMismatch',
        defaultMessage:
          'Not signed in with a subscription account (claude.ai or ChatGPT); Pantheon does not use API billing',
      });
    case 'account_check_timeout':
      return t({
        id: 'data.reason.accountCheckTimeout',
        defaultMessage:
          'Checking the signed-in account timed out; make sure the CLI is signed in and retry',
      });
    case 'native_session_busy':
      return t({
        id: 'data.reason.nativeSessionBusy',
        defaultMessage: 'This native session is running in a terminal; close it there to continue',
      });
    case 'git_required':
      return t({
        id: 'data.reason.gitRequired',
        defaultMessage:
          "This folder isn't a Git repository or has no commits yet; turn on automatic git init in settings, or initialize it yourself",
      });
    case 'protocol_mismatch':
      return t({
        id: 'data.reason.protocolMismatch',
        defaultMessage: "The app and daemon versions don't match; restart Pantheon",
      });
    case 'not_implemented':
      return t({
        id: 'data.reason.notImplemented',
        defaultMessage: 'This feature is not implemented yet',
      });
    default:
      return null;
  }
}

const GIT_FAILED = 'git_failed:';
const TESTS_DROPPED = /^tests_dropped: (.+): passed (\d+)→(\d+), skipped (\d+)→(\d+)$/;

export function reasonText(code: string): string {
  if (code.startsWith(GIT_FAILED))
    return t(
      { id: 'data.reason.gitFailed', defaultMessage: 'Git failed: {detail}' },
      { detail: code.slice(GIT_FAILED.length).trim() },
    );
  const dropped = TESTS_DROPPED.exec(code);
  if (dropped)
    return t(
      {
        id: 'data.reason.testsDropped',
        defaultMessage:
          'The test counts of gate {gate} differ from the last landing: passed {passedBefore}→{passed}, skipped {skippedBefore}→{skipped}',
      },
      {
        gate: dropped[1]!,
        passedBefore: dropped[2]!,
        passed: dropped[3]!,
        skippedBefore: dropped[4]!,
        skipped: dropped[5]!,
      },
    );
  return knownReason(code) ?? code;
}

export interface SharedPath {
  path: string;
  sessions: { id: string; title: string }[];
}

export const sharedPaths = (error: {
  code: string;
  details?: Record<string, unknown>;
}): SharedPath[] | null =>
  error.code === 'shared_paths' && Array.isArray(error.details?.paths)
    ? (error.details.paths as SharedPath[])
    : null;

export const sharedPathSessions = (file: SharedPath): string =>
  listText(...file.sessions.map((session) => session.title || session.id));

export function failureText(error: {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}): string {
  const shared = sharedPaths(error);
  if (shared)
    return t(
      { id: 'data.failure.sharedPaths', defaultMessage: '{reason}: {files}' },
      {
        reason: reasonText(error.code),
        files: listText(
          ...shared.map((file) =>
            t(
              { id: 'data.failure.sharedPath', defaultMessage: '{path} ({sessions})' },
              { path: file.path, sessions: sharedPathSessions(file) },
            ),
          ),
        ),
      },
    );
  const text =
    error.code === 'revision_conflict'
      ? t({
          id: 'data.failure.refreshed',
          defaultMessage: 'The data was refreshed; click again',
        })
      : reasonText(error.code);
  return text === error.code
    ? t(
        { id: 'data.failure.codeMessage', defaultMessage: '{code}: {message}' },
        { code: error.code, message: error.message },
      )
    : t(
        { id: 'data.failure.reasonMessage', defaultMessage: '{reason} ({message})' },
        { reason: text, message: error.message },
      );
}
