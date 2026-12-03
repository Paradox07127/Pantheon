import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
} from 'react';
import { flushSync } from 'react-dom';
import {
  BaseEdge,
  Handle,
  Position,
  ReactFlow,
  getBezierPath,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeChange,
  type NodeProps,
  type Viewport,
} from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import { Dialog } from '@base-ui/react/dialog';
import {
  Check,
  CircleDashed,
  Flag,
  Lock,
  RefreshCw,
  ShieldCheck,
  X,
  type LucideProps,
} from 'lucide-react';
import type { MilestoneState, ProjectPlanView, WorkbenchSession } from '@pantheon/protocol';
import { Clip } from '../../components/Clip';
import { DiffCounts } from '../../components/DiffCounts';
import { RuntimeGlyph, runtimeName } from '../../components/RuntimeGlyph';
import { StateGlyph, glyphLabel, type GlyphName } from '../../components/SessionStateIcon';
import { runCommand } from '../../data/commands';
import { t } from '../../i18n';
import { failureText } from '../../lib/daemon-text';
import { listText } from '../../lib/list-text';
import { scrimFlag } from '../../lib/root-flag';
import { clockDayText, durationText, useNow } from '../../lib/time-text';
import { GateResults } from '../sessions/GateResults';
import { EvidenceMark } from './EvidenceMark';
import {
  COMPACT_ZOOM,
  DOT_ZOOM,
  MAX_USER_ZOOM,
  MIN_USER_ZOOM,
  NODE_HEIGHT,
  NODE_WIDTH,
  canvasLayout,
  flowZoom,
  nodeItem,
  type CanvasLayout,
  type EdgeState,
} from './plan-canvas-layout';
import {
  gateRunsLabel,
  milestoneCount,
  planGlyph,
  planReason,
  planStage,
  type ShownPlanItem,
} from './project-model';
import './plan-canvas.css';

type Plan = NonNullable<ProjectPlanView['plan']>;
type Milestone = Plan['milestones'][number];

const FLOW_HEIGHT = 440;
const EDGE = 24;

type Look = 'queue' | 'run' | 'approval' | 'review' | 'done' | 'failed' | 'stuck';
type Tier = 'card' | 'pill' | 'dot';

const LOOK: Record<ShownPlanItem['status'], Look> = {
  not_started: 'queue',
  running: 'run',
  needs_you: 'approval',
  ready: 'review',
  merged: 'done',
  failed: 'failed',
  abandoned: 'stuck',
};

const LOOK_GLYPH: Record<Look, GlyphName> = {
  queue: 'idle',
  run: 'running',
  approval: 'approval',
  review: 'ready',
  done: 'merged',
  failed: 'failed',
  stuck: 'discarded',
};

const STAGE_AT: Partial<Record<ShownPlanItem['stage'], number>> = {
  plan: 0,
  write: 1,
  checks: 2,
  review: 3,
  merge: 4,
  landed: 5,
};
const STAGES = 5;

function LookGlyph({ look }: { look: Look }) {
  return (
    <span className="pc-ng" aria-hidden="true">
      <StateGlyph name={LOOK_GLYPH[look]} tone={look === 'queue' ? '--e-pend' : undefined} />
    </span>
  );
}

type ItemNode = Node<
  {
    item: ShownPlanItem;
    look: Look;
    line: string;
    why: string | null;
    now: number;
    selected: boolean;
    tier: Tier;
    tall: number;
  },
  'item'
>;

type MilestoneNode = Node<
  {
    milestone: Milestone;
    note: string | null;
    done: number;
    total: number;
    projectId: string | null;
    revision: number;
    now: number;
  },
  'milestone'
>;

type CanvasNode = ItemNode | MilestoneNode;

type StateEdgeType = Edge<{ state: EdgeState; gap: number }, 'state'>;

function StageBar({ item }: { item: ShownPlanItem }) {
  const at = STAGE_AT[item.stage];
  if (at === undefined) return null;
  const stage = planStage(item);
  return (
    <div className="pc-nrow">
      <span className="pc-nstg" role="img" aria-label={stage.label}>
        {Array.from({ length: STAGES }, (_, i) => (
          <i key={i} data-at={i < at ? 'done' : i === at ? 'now' : undefined} />
        ))}
      </span>
      <span className="pc-nstn">
        {t(
          { id: 'project.canvas.stageCount', defaultMessage: '{done} / {count}' },
          {
            done: at,
            count: STAGES,
          },
        )}
      </span>
      <Clip className="pc-nstw" text={stage.name} />
    </div>
  );
}

const SHOWN_CHECKS = 8;

function Amounts({ item }: { item: ShownPlanItem }) {
  const runs = item.gate_runs;
  const acceptance = item.acceptance?.length ?? 0;
  if (!runs.length && !item.diff && !acceptance) return null;
  const shown = Math.min(acceptance, acceptance > SHOWN_CHECKS ? SHOWN_CHECKS - 1 : SHOWN_CHECKS);
  return (
    <div className="pc-nrow pc-nq">
      {runs.length > 0 && (
        <>
          <span className="pc-ngate" role="img" aria-label={gateRunsLabel(runs)}>
            {runs.map((run, i) => (
              <i key={i} data-run={run} />
            ))}
          </span>
          <span className="pc-ngn">
            {t(
              { id: 'project.canvas.gateCount', defaultMessage: '{passed} / {count}' },
              {
                passed: runs.filter((run) => run === 'passed').length,
                count: runs.length,
              },
            )}
          </span>
        </>
      )}
      {item.diff && (
        <span className="pc-ndiff">
          <DiffCounts additions={item.diff.additions} deletions={item.diff.deletions} />
        </span>
      )}
      {acceptance > 0 && (
        <span
          className="pc-nacc"
          role="img"
          aria-label={t(
            {
              id: 'project.canvas.acceptance',
              defaultMessage:
                '{count, plural, one {# acceptance check} other {# acceptance checks}}',
            },
            { count: acceptance },
          )}
        >
          {Array.from({ length: shown }, (_, i) => (
            <i key={i} />
          ))}
          {shown < acceptance && `+${acceptance - shown}`}
        </span>
      )}
    </div>
  );
}

type Verdict = 'pending' | 'passed' | 'failed';

const VERDICT: Record<Verdict, { Icon: ComponentType<LucideProps>; label: () => string }> = {
  pending: {
    Icon: CircleDashed,
    label: () => t({ id: 'project.canvas.review.pending', defaultMessage: 'Review not decided' }),
  },
  passed: {
    Icon: Check,
    label: () => t({ id: 'project.canvas.review.passed', defaultMessage: 'Review passed' }),
  },
  failed: {
    Icon: X,
    label: () => t({ id: 'project.canvas.review.failed', defaultMessage: 'Review failed' }),
  },
};

function ExternalReview({
  review,
}: {
  review: NonNullable<NonNullable<ShownPlanItem['change']>['review']>;
}) {
  const verdict: Verdict = review.verdicts.some((v) => v.verdict === 'fail')
    ? 'failed'
    : review.verdicts.length
      ? 'passed'
      : 'pending';
  const { Icon, label } = VERDICT[verdict];
  const blocking = review.blocking_open > 0;
  return (
    <div className="pc-nrow pc-nrv">
      <span
        className="pc-nvd"
        data-verdict={verdict}
        {...(blocking ? { role: 'img', 'aria-label': label() } : { 'aria-hidden': true })}
      >
        <Icon aria-hidden="true" />
      </span>
      <span className="pc-na">
        {blocking
          ? t(
              {
                id: 'project.canvas.review.blocking',
                defaultMessage: 'External review {count} blocking',
              },
              { count: review.blocking_open },
            )
          : label()}
      </span>
    </div>
  );
}

function ItemCard({ data }: NodeProps<ItemNode>) {
  const { item, look, line, why, now, selected, tier, tall } = data;
  if (tier !== 'card')
    return (
      <>
        <Handle type="target" position={Position.Left} isConnectable={false} />
        <div className="pc-nmini" style={{ height: tall }}>
          {tier === 'dot' ? (
            <svg className="pc-ndot" data-look={look} viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="5" />
            </svg>
          ) : (
            <span className="pc-npill" data-look={look} data-sel={selected || undefined}>
              <LookGlyph look={look} />
              <span className="pc-nt">{item.title}</span>
            </span>
          )}
        </div>
        <Handle type="source" position={Position.Right} isConnectable={false} />
      </>
    );
  const runtime = item.change?.runtime;
  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div
        className="pc-nd"
        data-look={look}
        data-sel={selected || undefined}
        data-health={item.stuck_since ? 'stuck' : undefined}
      >
        <div className="pc-nrow pc-nh">
          <LookGlyph look={look} />
          <Clip className="pc-nt" text={item.title} />
        </div>
        <div className="pc-nrow pc-nw">
          {runtime && (
            <span className="pc-nrt" role="img" aria-label={runtimeName(runtime)}>
              <RuntimeGlyph runtime={runtime} size={16} />
            </span>
          )}
          <span className="pc-na">{line}</span>
          {item.stuck_since && (
            <span className="pc-ntm">{durationText(now - Date.parse(item.stuck_since))}</span>
          )}
        </div>
        {item.evidence ? (
          <div className="pc-nev">
            <EvidenceMark evidence={item.evidence} />
          </div>
        ) : (
          <StageBar item={item} />
        )}
        <Amounts item={item} />
        {item.change?.review && <ExternalReview review={item.change.review} />}
        {why && (
          <div className="pc-nrow pc-nwhy">
            <Clip className="pc-na" text={why} />
          </div>
        )}
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </>
  );
}

const MILESTONE_STATE: Record<MilestoneState, { glyph?: GlyphName; name: () => string }> = {
  locked: {
    name: () => t({ id: 'project.canvas.milestone.locked', defaultMessage: 'Locked' }),
  },
  open: {
    glyph: 'running',
    name: () => t({ id: 'project.canvas.milestone.open', defaultMessage: 'In progress' }),
  },
  checking: {
    glyph: 'running',
    name: () => t({ id: 'project.canvas.milestone.checking', defaultMessage: 'Checking' }),
  },
  check_failed: {
    glyph: 'failed',
    name: () => t({ id: 'project.canvas.milestone.checkFailed', defaultMessage: 'Checks failed' }),
  },
  waiting_you: {
    glyph: 'approval',
    name: () =>
      t({
        id: 'project.canvas.milestone.waitingYou',
        defaultMessage: 'Waiting for your acceptance',
      }),
  },
  done: {
    glyph: 'done',
    name: () => t({ id: 'project.canvas.milestone.finished', defaultMessage: 'Done' }),
  },
};

function waitsFor(plan: Plan, milestone: Milestone): string | null {
  const blocker = plan.milestones.find((m) => m.state !== 'done');
  if (milestone.state !== 'locked' || !blocker || blocker === milestone) return null;
  return t(
    { id: 'project.canvas.milestone.waitsFor', defaultMessage: 'Waits for {title} to finish' },
    { title: blocker.title },
  );
}

function milestoneNote(plan: Plan, milestone: Milestone): string | null {
  if (milestone.state !== 'done') return waitsFor(plan, milestone);
  return milestone.require_user_accept
    ? t({ id: 'project.canvas.milestone.byYou', defaultMessage: 'Accepted by you' })
    : t({ id: 'project.canvas.milestone.auto', defaultMessage: 'Accepted automatically' });
}

function checkNote(milestone: Milestone): string | null {
  const { check } = milestone;
  if (!check) return null;
  if (milestone.state === 'checking')
    return t(
      { id: 'project.canvas.milestone.checks', defaultMessage: 'Checks {passed} / {total}' },
      { passed: check.passed, total: check.total },
    );
  if (milestone.state === 'check_failed' && check.failed)
    return t(
      { id: 'project.canvas.milestone.checkFailedName', defaultMessage: '{name} failed' },
      { name: check.failed },
    );
  return null;
}

function checkLog(run: NonNullable<Milestone['check_run']>) {
  const checkedAt = Date.parse(run.finished_at ?? run.started_at);
  return {
    last: {
      commit: run.commit ?? '',
      checked_at: checkedAt,
      results: run.results.map((r) => ({
        name: r.name,
        exit_code: r.exit_code,
        timed_out: r.timed_out,
        output_tail: r.output,
        state: r.state,
        reason: r.reason,
        tests: r.tests,
        carried: r.carried,
      })),
    },
    run: {
      run_id: run.id,
      commit: run.commit ?? '',
      started_at: run.started_at,
      finished_at: run.finished_at ?? run.started_at,
      results: run.results.map((r) => ({
        name: r.name,
        command: r.argv,
        exit_code: r.exit_code,
        timed_out: r.timed_out,
        duration_ms: r.duration_ms,
      })),
    },
  };
}

function CheckLine({ milestone, now }: { milestone: Milestone; now: number }) {
  const run = milestone.check_run;
  return (
    <div className="pc-nrow pc-nw">
      <ShieldCheck className="pc-ms-gi" aria-hidden="true" />
      <span className="pc-na">{checkNote(milestone)}</span>
      {run && <span className="pc-ntm">{durationText(now - Date.parse(run.started_at))}</span>}
    </div>
  );
}

function failedCheck(
  milestone: Milestone,
  rerun: { busy: boolean; error: string | null } | null,
  onRerun: (() => void) | null,
  logs: boolean,
  setLogs: (open: boolean) => void,
) {
  const run = milestone.check_run;
  const failed = milestone.check?.failed;
  const code = run?.results.find((r) => r.name === failed)?.exit_code;
  return (
    <>
      {failed && (
        <div className="pc-nrow pc-nw">
          <Clip className="pc-na pc-ms-cmd" text={failed} />
          {code != null && (
            <span className="pc-ntm">
              {t(
                { id: 'project.canvas.milestone.exitCode', defaultMessage: 'exit {code}' },
                { code },
              )}
            </span>
          )}
        </div>
      )}
      <div className="pc-ms-acts">
        {run && (
          <button type="button" className="btn sm" onClick={() => setLogs(true)}>
            {t({ id: 'project.canvas.milestone.log', defaultMessage: 'View log' })}
          </button>
        )}
        {onRerun && (
          <button
            type="button"
            className="btn sm"
            disabled={rerun?.busy}
            aria-busy={rerun?.busy || undefined}
            onClick={onRerun}
          >
            <RefreshCw className="pc-ms-gi" aria-hidden="true" />
            {t({ id: 'project.canvas.milestone.recheck', defaultMessage: 'Rerun' })}
          </button>
        )}
      </div>
      {rerun?.error && (
        <div className="pc-ms-err" role="alert">
          {rerun.error}
        </div>
      )}
      {run && (
        <Dialog.Root open={logs} onOpenChange={setLogs}>
          <Dialog.Portal>
            <Dialog.Backdrop className="pj-scrim" ref={scrimFlag} />
            <Dialog.Popup className="pj-dlg pop">
              <div className="pj-dh">
                <Dialog.Title className="pj-dt">{milestone.title}</Dialog.Title>
              </div>
              {logs && (
                <div className="pj-stp">
                  <GateResults {...checkLog(run)} running={false} readOnly />
                </div>
              )}
            </Dialog.Popup>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </>
  );
}

const laneName = (plan: Plan, milestone: Milestone) =>
  listText(milestone.title, MILESTONE_STATE[milestone.state].name(), waitsFor(plan, milestone));

function MilestoneCard({ data }: NodeProps<MilestoneNode>) {
  const { milestone, note, done, total, projectId, revision, now } = data;
  const [ask, setAsk] = useState<{ busy: boolean; want: boolean; error: string | null }>({
    busy: false,
    want: false,
    error: null,
  });
  const [rerun, setRerun] = useState<{ busy: boolean; error: string | null } | null>(null);
  const [logs, setLogs] = useState(false);
  const state = MILESTONE_STATE[milestone.state];
  const Icon = milestone.state === 'locked' ? Lock : Flag;
  const percent = total ? Math.round((done / total) * 100) : 0;
  const send = async (want: boolean) => {
    if (!projectId || ask.busy) return;
    setAsk({ busy: true, want, error: null });
    const result = await runCommand(
      'project.plan.milestone.require',
      { project_id: projectId, milestone_id: milestone.id, required: want },
      revision,
    );
    setAsk({ busy: false, want, error: result.ok ? null : failureText(result.error) });
  };
  const recheck = async () => {
    if (!projectId || rerun?.busy) return;
    setRerun({ busy: true, error: null });
    const result = await runCommand(
      'project.plan.milestone.recheck',
      { project_id: projectId, milestone_id: milestone.id },
      revision,
    );
    setRerun({ busy: false, error: result.ok ? null : failureText(result.error) });
  };
  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="pc-nd pc-ms">
        <div className="pc-nrow pc-nh">
          <Icon className="pc-ms-ic" aria-hidden="true" />
          <Clip className="pc-nt" text={milestone.title} />
        </div>
        <div className="pc-ms-p">
          <svg
            className="pc-ms-ring"
            width="32"
            height="32"
            viewBox="0 0 32 32"
            role="img"
            aria-label={t(
              {
                id: 'project.canvas.milestone.done',
                defaultMessage: '{done} of {total} tasks done',
              },
              { done, total },
            )}
          >
            <circle cx="16" cy="16" r="13" pathLength={100} />
            <circle
              cx="16"
              cy="16"
              r="13"
              pathLength={100}
              strokeDasharray={`${percent} 100`}
              transform="rotate(-90 16 16)"
            />
          </svg>
          <span className="pc-ms-n" aria-hidden="true">
            {t(
              { id: 'project.plan.landedOfTotal', defaultMessage: '{landed} / {total}' },
              { landed: done, total },
            )}
          </span>
          <span className="pc-ms-s">
            {state.glyph && (
              <span className="pc-ng" aria-hidden="true">
                <StateGlyph name={state.glyph} />
              </span>
            )}
            {state.name()}
          </span>
        </div>
        {milestone.state === 'checking' && milestone.check && (
          <CheckLine milestone={milestone} now={now} />
        )}
        {milestone.state === 'check_failed' &&
          failedCheck(milestone, rerun, projectId ? () => void recheck() : null, logs, setLogs)}
        {note && (
          <div className="pc-nrow pc-nw">
            <Clip className="pc-na" text={note} />
            {milestone.done_at && (
              <span className="pc-ntm">{clockDayText(Date.parse(milestone.done_at), now)}</span>
            )}
          </div>
        )}
        {projectId && milestone.state !== 'done' && (
          <div className="pc-ms-x">
            <label className="pc-ms-sw">
              <input
                type="checkbox"
                className="ps-sw"
                checked={ask.busy ? ask.want : milestone.require_user_accept === true}
                aria-busy={ask.busy || undefined}
                onChange={(event) => void send(event.target.checked)}
              />
              {t({ id: 'project.canvas.milestone.require', defaultMessage: 'Ask me to accept' })}
            </label>
            {ask.error && (
              <div className="pc-ms-err" role="alert">
                {ask.error}
              </div>
            )}
          </div>
        )}
      </div>
    </>
  );
}

const EDGE_STATES: EdgeState[] = ['met', 'pending', 'active', 'blocked'];
const EDGE_COLOR: Record<EdgeState, string> = {
  met: 'var(--e-done)',
  pending: 'var(--e-str)',
  active: 'var(--e-act)',
  blocked: 'var(--bad)',
};

function StateEdge(props: EdgeProps<StateEdgeType>) {
  const { state, gap } = props.data!;
  const turn = Math.min(props.targetX, props.sourceX + gap);
  const [curve] = getBezierPath({ ...props, targetX: turn });
  const path = turn < props.targetX ? `${curve} L${props.targetX},${props.targetY}` : curve;
  return (
    <>
      <BaseEdge id={props.id} path={path} markerEnd={`url(#pc-ar-${state})`} />
      <path className="pc-pulse" d={path} />
    </>
  );
}

const NODE_TYPES = { item: ItemCard, milestone: MilestoneCard };
const EDGE_TYPES = { state: StateEdge };

const nodeHint = () =>
  t({
    id: 'project.canvas.nodeHint',
    defaultMessage: 'Press Enter or Space to open the task details.',
  });
const ARIA_LABELS = {
  get 'node.a11yDescription.default'() {
    return nodeHint();
  },
  get 'node.a11yDescription.keyboardDisabled'() {
    return nodeHint();
  },
};

function Lanes({
  layout,
  items,
  plan,
  viewport,
}: {
  layout: CanvasLayout;
  items: ReadonlyMap<string, ShownPlanItem>;
  plan: Plan;
  viewport: Viewport;
}) {
  const transform = `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`;
  const milestoneOf = (id: string | null) => plan.milestones.find((m) => m.id === id);
  return (
    <>
      <div className="pc-lanes" data-layer="fill" aria-hidden="true" style={{ transform }}>
        {layout.lanes
          .filter((lane) => milestoneOf(lane.id)?.state === 'locked')
          .map((lane) => (
            <div
              key={lane.id}
              className="pc-lane-fill"
              style={{ top: lane.y, height: lane.height, width: layout.width }}
            />
          ))}
      </div>
      <div className="pc-lanes" style={{ transform }}>
        {layout.lanes.map((lane) => {
          const count = milestoneCount(lane.items.map((id) => items.get(id)!));
          const milestone = milestoneOf(lane.id);
          return (
            <div
              key={lane.id ?? ''}
              className="pc-lane"
              data-state={milestone?.state}
              style={{ top: lane.y, height: lane.height, width: layout.width }}
              {...(milestone && { role: 'group', 'aria-label': laneName(plan, milestone) })}
            >
              <span className="pc-lane-h">
                {milestone?.state === 'locked' && (
                  <Lock className="pc-lane-lk" aria-hidden="true" />
                )}
                <Clip className="pc-lane-t" text={lane.title} />
              </span>
              <span className="pc-lane-bar" role="img" aria-label={count.label}>
                {count.parts.map((part) => (
                  <i key={part.bucket} data-tone={part.bucket} style={{ flexGrow: part.count }} />
                ))}
              </span>
              <span className="pc-lane-n" aria-hidden="true">
                {t(
                  { id: 'project.plan.landedOfTotal', defaultMessage: '{landed} / {total}' },
                  { landed: count.landed, total: count.total },
                )}
              </span>
            </div>
          );
        })}
      </div>
    </>
  );
}

function measured(heights: ReadonlyMap<string, number>, changes: NodeChange<CanvasNode>[]) {
  const next = new Map(heights);
  for (const c of changes)
    if (c.type === 'dimensions' && c.dimensions) next.set(c.id, c.dimensions.height);
  return [...next].every(([id, h]) => heights.get(id) === h) ? heights : next;
}

type Mark = Look | 'stalled';

const MARK_NAME: Record<Mark, () => string> = {
  queue: () => t({ id: 'project.plan.stage.notStarted', defaultMessage: 'Not started' }),
  run: () => t({ id: 'project.status.running', defaultMessage: 'Running' }),
  approval: () => t({ id: 'project.status.waiting', defaultMessage: 'Waiting for you' }),
  review: () => t({ id: 'project.canvas.legend.review', defaultMessage: 'Awaiting review' }),
  done: () => t({ id: 'project.plan.stage.landed', defaultMessage: 'Landed' }),
  failed: () => t({ id: 'project.status.failed', defaultMessage: 'Failed' }),
  stuck: () => t({ id: 'project.plan.stage.abandoned', defaultMessage: 'Abandoned' }),
  stalled: () => t({ id: 'project.canvas.legend.stalled', defaultMessage: 'Stuck' }),
};

const EDGE_NAME: Record<EdgeState, () => string> = {
  met: () => t({ id: 'project.plan.stage.landed', defaultMessage: 'Landed' }),
  active: () => t({ id: 'project.canvas.legend.active', defaultMessage: 'In progress' }),
  blocked: () => t({ id: 'project.canvas.legend.blocked', defaultMessage: 'Blocked' }),
  pending: () => t({ id: 'project.plan.stage.notStarted', defaultMessage: 'Not started' }),
};

export function PlanLegend({ plan, layout }: { plan: Plan; layout: CanvasLayout }) {
  const shown = new Set(layout.nodes.map((n) => n.item));
  const items = plan.items.filter((item) => !item.dropped && shown.has(item.id));
  if (!items.length) return null;
  const looks = new Set<Mark>(items.map((item) => LOOK[item.status]));
  if (items.some((item) => item.stuck_since)) looks.add('stalled');
  const edges = new Set(layout.edges.map((e) => e.state));
  return (
    <div className="pc-lg">
      <ul
        className="pc-lgl"
        aria-label={t({ id: 'project.canvas.legend.cards', defaultMessage: 'Task states' })}
      >
        {(Object.keys(MARK_NAME) as Mark[])
          .filter((mark) => looks.has(mark))
          .map((mark) => (
            <li key={mark}>
              <i className="pc-lg-dot" data-look={mark} aria-hidden="true" />
              {MARK_NAME[mark]()}
            </li>
          ))}
      </ul>
      {edges.size > 0 && (
        <ul
          className="pc-lgl"
          aria-label={t({ id: 'project.canvas.legend.edges', defaultMessage: 'Links' })}
        >
          {(Object.keys(EDGE_NAME) as EdgeState[])
            .filter((state) => edges.has(state))
            .map((state) => (
              <li key={state}>
                <svg className="pc-lg-ln" data-state={state} viewBox="0 0 24 8" aria-hidden="true">
                  <path
                    d="M0,4H24"
                    style={{ stroke: EDGE_COLOR[state] }}
                    markerEnd={`url(#pc-ar-${state})`}
                  />
                </svg>
                {EDGE_NAME[state]()}
              </li>
            ))}
        </ul>
      )}
    </div>
  );
}

const tierOf = (zoom: number): Tier =>
  zoom < DOT_ZOOM ? 'dot' : zoom < COMPACT_ZOOM ? 'pill' : 'card';

export function PlanCanvas({
  plan,
  sessions,
  selected,
  onSelect,
  projectId = null,
}: {
  plan: Plan;
  sessions: readonly WorkbenchSession[] | null;
  selected: string | null;
  onSelect: (itemId: string) => void;
  projectId?: string | null;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = box.current!;
    setWidth(el.clientWidth);
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const now = useNow(60_000);
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  const layout = useMemo(
    () => canvasLayout(plan, width - 2 * EDGE, heights),
    [plan, width, heights],
  );
  const zoom = flowZoom(width - 2 * EDGE, layout.width);
  const height = Math.min(FLOW_HEIGHT, Math.round(layout.height * zoom + 2 * EDGE));
  const fit = JSON.stringify([
    width,
    zoom,
    layout.lanes.map((lane) => [lane.id, lane.items]),
    layout.edges.map((e) => [e.from, e.to]),
  ]);
  const [view, setView] = useState({ fit, viewport: { x: EDGE, y: EDGE, zoom } });
  if (view.fit !== fit) setView({ fit, viewport: { x: EDGE, y: EDGE, zoom } });
  const viewport = view.fit === fit ? view.viewport : { x: EDGE, y: EDGE, zoom };
  const tier = tierOf(viewport.zoom);
  const items = useMemo(
    () =>
      new Map(
        plan.items
          .filter((item): item is ShownPlanItem => !item.dropped)
          .map((item) => [item.id, item]),
      ),
    [plan],
  );
  const nodes = useMemo(
    () =>
      layout.nodes.map((n): CanvasNode => {
        const place = {
          id: n.id,
          position: { x: n.x, y: n.y },
          width: NODE_WIDTH,
          initialHeight: NODE_HEIGHT,
          ...(heights.has(n.id) && {
            measured: { width: NODE_WIDTH, height: heights.get(n.id)! },
          }),
        };
        if (n.milestone !== undefined) {
          const lane = layout.lanes.find((l) => l.id === n.milestone)!;
          const count = milestoneCount(lane.items.map((id) => items.get(id)!));
          const milestone = plan.milestones.find((m) => m.id === n.milestone)!;
          const note = milestoneNote(plan, milestone);
          return {
            ...place,
            type: 'milestone',
            focusable: false,
            ariaRole: 'group',
            ariaLabel: listText(
              t(
                { id: 'project.canvas.milestone.name', defaultMessage: 'Milestone {title}' },
                { title: milestone.title },
              ),
              MILESTONE_STATE[milestone.state].name(),
              note,
              checkNote(milestone),
            ),
            data: {
              milestone,
              note,
              done: count.landed,
              total: count.total,
              projectId,
              revision: plan.revision,
              now,
            },
          };
        }
        const item = items.get(n.item!)!;
        const line = glyphLabel(planGlyph(item));
        const reason = planReason(item, plan.items, sessions);
        const locked = plan.milestones.some((m) => m.id === n.lane && m.state === 'locked');
        return {
          ...place,
          type: 'item',
          ...(locked && { className: 'pc-n-locked' }),
          ariaLabel: listText(item.title, line),
          data: {
            item,
            look: LOOK[item.status],
            line,
            why: item.failure?.reason ?? (reason && 'text' in reason ? reason.text : null),
            now,
            selected: item.id === selected,
            tier,
            tall: heights.get(n.id) ?? NODE_HEIGHT,
          },
        };
      }),
    [layout, items, plan, sessions, selected, tier, heights, now, projectId],
  );
  const edges = useMemo(() => {
    const at = new Map(layout.nodes.map((n) => [n.id, n]));
    const lane = (id: string) => at.get(id)!.lane;
    const title = (id: string) => {
      const n = at.get(id)!;
      return n.item !== undefined
        ? items.get(n.item)!.title
        : layout.lanes.find((l) => l.id === n.lane)!.title;
    };
    return layout.edges.map((e): StateEdgeType => ({
      id: `${e.from}->${e.to}`,
      source: e.from,
      target: e.to,
      type: 'state',
      focusable: false,
      ariaLabel: t(
        { id: 'project.canvas.edge', defaultMessage: '{from} to {to}' },
        { from: title(e.from), to: title(e.to) },
      ),
      data: { state: e.state, gap: layout.gap },
      className: `pc-e pc-e-${e.state}${lane(e.from) !== lane(e.to) ? ' pc-e-cross' : ''}`,
    }));
  }, [layout, items]);
  return (
    <>
      <PlanLegend plan={plan} layout={layout} />
      <div
        ref={box}
        className="pc"
        style={{ '--pc-z': viewport.zoom } as CSSProperties}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          const id = (event.target as HTMLElement).closest<HTMLElement>('.react-flow__node')
            ?.dataset.id;
          const item = id ? nodeItem(id) : null;
          if (item) {
            event.preventDefault();
            onSelect(item);
          }
        }}
      >
        <svg className="pc-defs" aria-hidden="true">
          <defs>
            {EDGE_STATES.map((state) => (
              <marker
                key={state}
                id={`pc-ar-${state}`}
                viewBox="0 0 6 6"
                refX="6"
                refY="3"
                markerWidth="6"
                markerHeight="6"
                markerUnits="userSpaceOnUse"
                orient="auto"
              >
                {state === 'blocked' ? (
                  <path
                    d="M1,1L5,5M5,1L1,5"
                    style={{ fill: 'none', stroke: EDGE_COLOR[state], strokeWidth: 1.5 }}
                  />
                ) : (
                  <path d="M0,0L6,3L0,6z" style={{ fill: EDGE_COLOR[state] }} />
                )}
              </marker>
            ))}
          </defs>
        </svg>
        <div className="pc-pane" style={{ height }}>
          {width > 0 && (
            <>
              <Lanes layout={layout} items={items} plan={plan} viewport={viewport} />
              <ReactFlow<CanvasNode, StateEdgeType>
                nodes={nodes}
                edges={edges}
                nodeTypes={NODE_TYPES}
                edgeTypes={EDGE_TYPES}
                viewport={viewport}
                onViewportChange={(next) => setView({ fit, viewport: next })}
                onNodesChange={(changes) =>
                  changes.some((c) => c.type === 'dimensions') &&
                  flushSync(() => setHeights((before) => measured(before, changes)))
                }
                onNodeClick={(_, node) => {
                  const item = nodeItem(node.id);
                  if (item) onSelect(item);
                }}
                nodesDraggable={false}
                nodesConnectable={false}
                elementsSelectable={false}
                nodesFocusable
                edgesFocusable={false}
                deleteKeyCode={null}
                ariaLabelConfig={ARIA_LABELS}
                zoomOnScroll={false}
                preventScrolling={false}
                minZoom={MIN_USER_ZOOM}
                maxZoom={MAX_USER_ZOOM}
                proOptions={{ hideAttribution: true }}
              />
            </>
          )}
        </div>
      </div>
    </>
  );
}
