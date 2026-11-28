import { useState } from 'react';
import { create } from 'zustand';
import { ChevronDown, FileText, Folder, GitBranch, Laptop } from 'lucide-react';
import type { BoardSnapshot, WorkbenchSession } from '@pantheon/protocol';
import { AgentTypeIcon, agentTypeName } from '../../components/AgentTypeIcon';
import { RuntimeGlyph } from '../../components/RuntimeGlyph';
import { useBoard } from '../../data/board';
import { useDevices } from '../../data/devices';
import { useSessionMcpServers } from '../../data/extensions';
import { useFactsRead } from '../../data/facts-read';
import { useFeedback } from '../../data/feedback';
import { contextShare } from '../../data/logs';
import { useRuntimeStatus } from '../../data/runtime-status';
import { useSessionDisplay } from '../../data/session-display';
import { subagentCall, toolLabel } from '../../data/tool-calls';
import { elapsedText, toolDuration, toolState, type Session } from '../../data/transcript';
import { useSessionGates, useSessionPreflight } from '../../data/session-panel';
import { useSessionDiff } from '../../data/workbench-sessions';
import { t } from '../../i18n';
import { holdRootFlag } from '../../lib/root-flag';
import {
  endedText,
  readsDiff,
  conflictItem,
  gateSummary,
  inspectorTabs,
  mergeBlock,
  readOnlySession,
  sessionRow,
  sourceBranch,
  type PanelTab,
} from './model';
import { detachedText, sessionBranch } from './inspector-model';
import { MergeBar } from './panel';
import { useThreadTurns } from './trace';
import { NO_FEEDBACK, readFailed } from './shared';
import { useTurnScope } from './TurnMenu';
import { tokenText } from '../../lib/number-text';
import { ContextBreakdown } from './ContextBreakdown';
import { CALL_STATE, StateMark } from './items';
import {
  dispatchedAgents,
  folderParts,
  planSteps,
  toolTally,
  type ToolKind,
} from './overview-model';
import './overview.css';

/** The changes tab shows the whole branch under this value, else the turn whose id it is. */
export const BRANCH = '';

/** The file an output asked the changes tab to show, by session. */
export const useChangedFile = create<Record<string, string>>()(() => ({}));

/** Asks the changes tab for the whole branch at the file, for an output with no file left to read. */
export function showChangedFile(sessionId: string, path: string): void {
  useChangedFile.setState({ [sessionId]: path });
  useTurnScope.getState().set(sessionId, BRANCH);
}

export const fileTotals = (
  files: readonly { additions: number | null; deletions: number | null }[],
) => ({
  files: files.length,
  additions: files.reduce((total, f) => total + (f.additions ?? 0), 0),
  deletions: files.reduce((total, f) => total + (f.deletions ?? 0), 0),
});

/** What the session card and the inspector's summary and merge bar read of a session. */
export function useSessionCard(
  sessionId: string,
  listed: WorkbenchSession | null,
  session: Session | null,
) {
  const worktree = inspectorTabs(listed).includes('changes');
  // A session in its own folder is never gated or merged; one not listed yet may have no worktree.
  const mergeable = listed !== null && inspectorTabs(listed).includes('checks');
  const ended = endedText(listed);
  const live = listed !== null && !ended;
  // A merged session's diff is read from its source.
  const diff = useSessionDiff(readsDiff(listed) ? sessionId : null);
  const gates = useSessionGates(mergeable ? sessionId : null);
  const workspace = useBoard(
    (s) => s.board?.workspaces.find((w) => w.id === listed?.workspace_id) ?? null,
  );
  // Git cannot read a worktree that is still being set up.
  const settingUp = !!workspace?.provisioning && workspace.provisioning.state !== 'ready';
  const preflight = useSessionPreflight(mergeable && live && !settingUp ? sessionId : null);
  const projectId = session?.project_id ?? null;
  const facts = useFactsRead(projectId).read?.facts ?? null;
  const branch = sourceBranch(facts, workspace?.source ?? null);
  const files = diff.data?.files;
  const totals = files ? fileTotals(files) : (listed?.changes ?? null);
  return {
    worktree,
    mergeable,
    ended,
    live,
    diff,
    gates,
    preflight,
    projectId,
    workspace,
    facts,
    branch,
    totals,
    block: mergeBlock(listed?.merge ?? null),
    merging: listed?.state === 'merging',
    title: listed ? sessionRow(listed).title : (session?.title ?? ''),
  };
}

const TOOL_KIND: Record<ToolKind, { readonly label: string }> = {
  read: {
    get label() {
      return t({ id: 'sessions.overview.toolRead', defaultMessage: 'Read' });
    },
  },
  edit: {
    get label() {
      return t({ id: 'sessions.overview.toolEdit', defaultMessage: 'Edit' });
    },
  },
  run: {
    get label() {
      return t({ id: 'sessions.overview.toolRun', defaultMessage: 'Run' });
    },
  },
  other: {
    get label() {
      return t({ id: 'sessions.overview.toolOther', defaultMessage: 'Other' });
    },
  },
};

const foldKey = (sessionId: string) => `pantheon.overview.${sessionId}`;

const usageCount = (usage: unknown, key: string): number | null => {
  const value = usage && typeof usage === 'object' ? (usage as Record<string, unknown>)[key] : null;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
};

const NO_PROJECTS: BoardSnapshot['projects'] = [];
// The toast stack keeps within the overview column while one is in the page (toast.css).
const overviewFlag = () => holdRootFlag('session-overview');

/** The session's overview, a panel at the thread's right, over its merge bar. */
export function SessionCard(props: {
  sessionId: string;
  listed: WorkbenchSession | null;
  session: Session | null;
  onTab: (tab: PanelTab) => void;
}) {
  const {
    mergeable,
    live,
    diff,
    gates,
    preflight,
    projectId,
    workspace,
    facts,
    branch,
    block,
    merging,
    title,
  } = useSessionCard(props.sessionId, props.listed, props.session);
  const projects = useBoard((s) => s.board?.projects ?? NO_PROJECTS);
  const devices = useDevices().read;
  const feedback = useFeedback((s) => s.items[props.sessionId]) ?? NO_FEEDBACK;
  const readOnly = readOnlySession(props.listed);
  const conflict =
    block?.request != null ? conflictItem({ text: block.text, request: block.request }) : null;
  const attached = conflict !== null && feedback.some((item) => item.id === conflict.id);
  const { turns, usage } = useThreadTurns(props.sessionId);
  const display = useSessionDisplay();
  // The session's own choice, else the one chosen in Session display.
  const [folded, setFolded] = useState(() => {
    try {
      const stored = localStorage.getItem(foldKey(props.sessionId));
      return stored ? stored === 'folded' : display.overview === 'folded';
    } catch {
      return display.overview === 'folded';
    }
  });
  const plan = planSteps(turns);
  const done = plan?.filter((step) => step.status === 'completed').length ?? 0;
  const current =
    plan?.find((step) => step.status === 'in_progress') ??
    plan?.find((step) => step.status === 'pending');
  const agents = dispatchedAgents(turns);
  const tools = toolTally(turns);
  const calls = tools.reduce((sum, kind) => sum + kind.count, 0);
  const context = display.context_usage ? contextShare(usage) : null;
  const input = usageCount(usage, 'input_tokens');
  const output = usageCount(usage, 'output_tokens');
  const cached = usageCount(usage, 'cached_input_tokens');
  const runtime = props.listed?.runtime ?? props.session?.runtime ?? '';
  const runtimeStatus = useRuntimeStatus('writer');
  const report =
    runtimeStatus.read.state === 'ready'
      ? runtimeStatus.read.statuses.find((s) => s.runtime === runtime)
      : undefined;
  const servers = useSessionMcpServers(props.sessionId);
  const merge = mergeable && (live || block !== null || gateSummary(gates.data) !== 'none');
  const deviceId = props.listed?.device_id ?? 'local';
  const device =
    devices.state === 'ready' ? devices.devices.find((d) => d.id === deviceId) : undefined;
  const machine = device?.name ?? (deviceId === 'local' ? null : deviceId);
  const path = workspace?.path ?? projects.find((p) => p.id === projectId)?.roots[0] ?? null;
  const folder = path === null ? null : folderParts(path, device?.home ?? null);
  // A session without a worktree runs in the project's first folder.
  const onBranch = sessionBranch(
    props.listed,
    props.listed?.workspace_id === null ? (facts?.folders[0]?.branch ?? null) : branch,
  );
  // Pantheon's own server carries its tools to every session; it is not one of the user's connectors.
  const connectors = servers.filter(
    (server) => server.state !== 'disabled' && server.name !== 'pantheon',
  );
  const outputs = diff.data?.files ?? [];
  const placed = machine !== null || folder !== null || onBranch !== null;
  if (
    !placed &&
    !context &&
    !connectors.length &&
    !outputs.length &&
    !plan &&
    !agents.length &&
    !calls &&
    !merge
  )
    return null;
  const fold = () => {
    setFolded(!folded);
    try {
      localStorage.setItem(foldKey(props.sessionId), folded ? 'open' : 'folded');
    } catch {
      // The choice still holds until the app closes.
    }
  };
  const separator = t({ id: 'sessions.parts.separator', defaultMessage: ', ' });
  const overview = t({ id: 'sessions.overview.title', defaultMessage: 'Overview' });
  const environment = t({ id: 'sessions.overview.environment', defaultMessage: 'Environment' });
  const contextTitle = t({ id: 'sessions.overview.context', defaultMessage: 'Context' });
  const connectorsTitle = t({ id: 'sessions.overview.connectors', defaultMessage: 'Connectors' });
  const outputsTitle = t({ id: 'sessions.overview.outputs', defaultMessage: 'Outputs' });
  return (
    <aside className="ov-card" aria-label={overview} ref={overviewFlag}>
      <div className="ov-hd">
        <span className="ov-t">{overview}</span>
        <button
          type="button"
          className="ib ov-tog"
          aria-label={
            folded
              ? t({ id: 'sessions.overview.expand', defaultMessage: 'Expand overview' })
              : t({ id: 'sessions.overview.collapse', defaultMessage: 'Collapse overview' })
          }
          aria-expanded={!folded}
          onClick={fold}
        >
          <ChevronDown aria-hidden="true" />
        </button>
      </div>
      {!folded && placed && (
        <section className="ov-sec" aria-label={environment}>
          <h2 className="ov-h">{environment}</h2>
          {machine !== null && (
            <div className="ov-row">
              <Laptop
                className="ov-ic"
                role="img"
                aria-label={t({ id: 'sessions.overview.machine', defaultMessage: 'Machine' })}
              />
              <span className="ov-cut">{machine}</span>
            </div>
          )}
          {folder !== null && (
            <div className="ov-row" title={path!}>
              <Folder
                className="ov-ic"
                role="img"
                aria-label={t({ id: 'sessions.overview.folder', defaultMessage: 'Folder' })}
              />
              <span className="ov-cut">{folder.name}</span>
              <span className="ov-cut mono ov-path">{folder.parent}</span>
            </div>
          )}
          {onBranch !== null && (
            <div className="ov-row">
              <GitBranch
                className="ov-ic"
                role="img"
                aria-label={t({ id: 'sessions.overview.branch', defaultMessage: 'Branch' })}
              />
              <span className="ov-cut">{onBranch.name ?? detachedText()}</span>
            </div>
          )}
        </section>
      )}
      {!folded && context && (
        <section className="ov-sec ov-cx" aria-label={contextTitle}>
          <h2 className="ov-h">{contextTitle}</h2>
          <ContextBreakdown
            usage={usage}
            runtime={runtime}
            model={props.session?.reported_model ?? props.listed?.model ?? null}
            quota={report?.quota}
          />
          {(input !== null || output !== null) && (
            <div className="ov-row ov-n">
              {input !== null && (
                <span>
                  {t(
                    { id: 'sessions.overview.input', defaultMessage: 'Input {tokens}' },
                    { tokens: tokenText(input) },
                  )}
                </span>
              )}
              {output !== null && (
                <span>
                  {t(
                    { id: 'sessions.overview.output', defaultMessage: 'Output {tokens}' },
                    { tokens: tokenText(output) },
                  )}
                </span>
              )}
              {input && cached !== null ? (
                <span className="ov-end">
                  {t(
                    { id: 'sessions.overview.cache', defaultMessage: 'Cache {share}' },
                    { share: `${Math.round((cached / input) * 100)}%` },
                  )}
                </span>
              ) : null}
            </div>
          )}
        </section>
      )}
      {!folded && connectors.length > 0 && (
        <section className="ov-sec" aria-label={connectorsTitle}>
          <h2 className="ov-h">{connectorsTitle}</h2>
          <ul className="ov-list">
            {connectors.map((server) => (
              <li key={server.name} className="ov-row">
                <span className="ov-badge" aria-hidden="true">
                  {server.name.charAt(0).toUpperCase()}
                </span>
                <span className="ov-cut">{server.name}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!folded && outputs.length > 0 && (
        <section className="ov-sec" aria-label={outputsTitle}>
          <h2 className="ov-h">{outputsTitle}</h2>
          <ul className="ov-list">
            {outputs.map((file) => (
              <li key={file.path}>
                <button
                  type="button"
                  className="ov-row ov-file"
                  aria-label={file.path}
                  title={file.path}
                  onClick={() => {
                    showChangedFile(props.sessionId, file.path);
                    props.onTab('diff');
                  }}
                >
                  <FileText className="ov-ic" aria-hidden="true" />
                  <span className="ov-cut">{file.path.split('/').pop()}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!folded && plan && (
        <button type="button" className="ov-sec ov-fs" onClick={() => props.onTab('plan')}>
          <span className="ov-row">
            <span className="ov-cap">
              {t({ id: 'sessions.overview.plan', defaultMessage: 'Plan' })}
            </span>
            <span className="ov-meter" aria-hidden="true">
              <i style={{ transform: `scaleX(${done / plan.length})` }} />
            </span>
            <span className="ov-n">
              {done} / {plan.length}
            </span>
          </span>
          {current && (
            <span className="ov-row">
              {current.status === 'in_progress' && props.listed?.state === 'waiting' ? (
                <span
                  className="ss-st"
                  data-step="in_progress"
                  data-wait
                  role="img"
                  aria-label={t({ id: 'sessions.card.waiting', defaultMessage: 'Waiting for you' })}
                />
              ) : current.status === 'in_progress' ? (
                <span className="ov-glyph" role="img" aria-label={CALL_STATE.running.label}>
                  <StateMark state="running" />
                </span>
              ) : (
                <span className="ov-glyph" aria-hidden="true" />
              )}
              <span className="ov-cut">{current.title}</span>
            </span>
          )}
        </button>
      )}
      {!folded && agents.length > 0 && (
        <div className="ov-sec">
          <div className="ov-row">
            <span className="ov-cap">
              {t({ id: 'sessions.overview.agents', defaultMessage: 'Agents' })}
            </span>
            <span className="ov-n ov-end">{agents.length}</span>
          </div>
          {agents.map(({ agent, ended }) => {
            const info = subagentCall(agent.name, agent.input)!;
            const state = toolState(agent, ended);
            const duration = toolDuration(agent);
            return (
              <div key={agent.id} className="ov-row">
                <RuntimeGlyph runtime={runtime} />
                {info.type ? <AgentTypeIcon type={info.type} /> : <span className="ov-glyph" />}
                <span className="ov-cut ov-name">
                  {info.type ? agentTypeName(info.type) : toolLabel(agent.name, agent.input).title}
                </span>
                <span className="ov-glyph" role="img" aria-label={CALL_STATE[state].label}>
                  <StateMark state={state} />
                </span>
                <span className="ov-time mono">
                  {duration === null ? '' : elapsedText(duration)}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {!folded && calls > 0 && (
        <div className="ov-sec">
          <div className="ov-row">
            <span className="ov-cap">
              {t({ id: 'sessions.overview.tools', defaultMessage: 'Tools' })}
            </span>
            <span className="ov-n ov-end">
              {t(
                {
                  id: 'sessions.overview.calls',
                  defaultMessage: '{count, plural, one {# call} other {# calls}}',
                },
                { count: calls },
              )}
            </span>
          </div>
          <span
            className="ov-seg"
            role="img"
            aria-label={t(
              { id: 'sessions.overview.toolsBar', defaultMessage: 'Tool calls: {parts}' },
              {
                parts: tools
                  .map(({ kind, count }) =>
                    t(
                      { id: 'sessions.overview.toolCount', defaultMessage: '{kind} {count}' },
                      { kind: TOOL_KIND[kind].label, count },
                    ),
                  )
                  .join(separator),
              },
            )}
          >
            {tools.map(({ kind, count }) => (
              <i key={kind} data-kind={kind} style={{ flexGrow: count }} />
            ))}
          </span>
          <div className="ov-lg" aria-hidden="true">
            {tools.map(({ kind, count }) => (
              <span key={kind}>
                <i className="ov-dot" data-kind={kind} />
                {TOOL_KIND[kind].label}
                <span className="ov-num">{count}</span>
              </span>
            ))}
          </div>
        </div>
      )}
      {!folded && merge && (
        <div className="ss-pf">
          {block && (
            <div className="ss-cerr" role="alert">
              {block.text}
              {!readOnly && conflict && (
                <>
                  {' '}
                  <button
                    type="button"
                    className="btn"
                    aria-label={t({
                      id: 'sessions.screen.attachConflict',
                      defaultMessage: 'Attach conflict',
                    })}
                    aria-pressed={attached}
                    onClick={() =>
                      attached
                        ? useFeedback.getState().remove(props.sessionId, conflict.id)
                        : useFeedback.getState().add(props.sessionId, conflict)
                    }
                  >
                    {t({ id: 'sessions.screen.attachConflict', defaultMessage: 'Attach conflict' })}
                  </button>
                </>
              )}
            </div>
          )}
          {readFailed(preflight)}
          <MergeBar
            sessionId={props.sessionId}
            revision={props.session?.revision ?? null}
            live={live}
            merging={merging}
            cancelling={props.listed?.merge?.cancel_requested}
            preflight={preflight.data}
            preflightError={preflight.error}
            onPreflight={preflight.reload}
            gates={gates.data}
            branch={branch}
            source={title}
            onChecks={() => props.onTab('checks')}
            listed={props.listed}
            head={diff.data?.head_sha ?? null}
            feedback={feedback}
            direct={!!props.session?.conductor}
          />
        </div>
      )}
    </aside>
  );
}
