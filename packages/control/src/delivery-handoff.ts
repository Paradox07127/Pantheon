import { resolveInboxAction } from './delivery-inbox.js';
import { realpathSync, statSync } from 'node:fs';
import {
  DomainError,
  hash,
  id,
  requireThat,
  credentialRole,
  type BotCapability,
  type Delivery,
  type DeliveryHandoff,
  type Principal,
  type Project,
  type Review,
  type Session,
  type SessionTurn,
  type Workspace,
} from '@pantheon/domain';
import { inputSchemas, type DeliveryHandoffCandidate } from '@pantheon/protocol';
import { requesterRefusal, takeOverDelivery, userOrBot } from './bots.js';
import {
  projectAccess,
  revision,
  type ControlContext,
  type Preparers,
  type Handlers,
} from './context.js';
import { deliveryRead, deliveryAttempts, deliveryReviewFor } from './delivery.js';
import { requireDeliveryContract } from './delivery-contract.js';
import { blockingUnresolved, failingVerdict } from './review-verdict.js';
import { runGit } from './git.js';
import { onDevice } from './remote-workspace.js';
import { isRuntimeHeld } from './runtime-hold.js';
import { projectOverBudget, workflowPolicy } from './workflow-policy.js';
import { workspaceReadAccess } from './workspace.js';
import {
  canOfferHandoff,
  changeHandoff,
  deliveryHandoffs,
  pendingTurnOutbox,
  publicHandoff,
  type StoredHandoff,
} from './delivery-handoff-state.js';

type OfferInput = ReturnType<(typeof inputSchemas)['delivery.handoff.offer']['parse']>;
function contract(
  ctx: ControlContext,
  p: Principal,
  deliveryId: string,
  capability: BotCapability = 'read',
) {
  const d = ctx.store.must<Delivery>('deliveries', deliveryId);
  userOrBot(ctx, p, d.project_id, capability, capability === 'read' ? undefined : d);
  projectAccess(ctx, p, d.project_id, 'delivery.handoff.candidates');
  const project = ctx.store.must<Project>('projects', d.project_id);
  requireThat(
    project.removed_at === undefined && project.roots.includes(d.root),
    'scope_violation',
    'Delivery root is no longer in the project.',
  );
  return d;
}

function binding(ctx: ControlContext, d: Delivery, s: Session) {
  requireThat(
    s.project_id === d.project_id &&
      s.runtime === d.writer &&
      !onDevice(s) &&
      !credentialRole(s) &&
      !s.range_story &&
      !s.outcome &&
      !s.queued_handoff &&
      !s.rollback_pending &&
      !s.stop_requested &&
      !s.stop_pending &&
      s.archived_at === undefined &&
      s.merge?.state !== 'running' &&
      s.gate_run?.state !== 'running' &&
      ['open', 'running'].includes(s.state) &&
      s.permission_mode !== 'plan' &&
      s.workspace_id,
    'handoff_writer_unavailable',
    'Choose an open local writer session on the delivery branch.',
  );
  const w = ctx.store.must<Workspace>('workspaces', s.workspace_id);
  requireThat(
    w.project_id === d.project_id &&
      w.removed_at === undefined &&
      w.owner === 'none' &&
      (w.kind === 'linked_worktree'
        ? w.source === d.root && (!w.provisioning || w.provisioning.state === 'ready')
        : w.path === d.root),
    'handoff_workspace_changed',
    'Writer workspace is not available on this repository.',
  );
  return w;
}

async function gitValue(cwd: string, args: string[]) {
  const result = await runGit(cwd, args, undefined, true, { timeout_ms: 5000, max_buffer: 8192 });
  requireThat(
    result.exit_code === 0,
    'handoff_workspace_changed',
    'Cannot verify the writer checkout.',
  );
  return result.stdout.toString().trim();
}
async function checkout(ctx: ControlContext, d: Delivery, s: Session, w: Workspace) {
  requireThat(
    realpathSync(w.path) === w.path && realpathSync(d.root) === d.root,
    'handoff_workspace_changed',
    'Writer checkout moved.',
  );
  if (w.kind === 'linked_worktree')
    workspaceReadAccess(ctx, { id: 'handoff-scope', role: 'user' }, w);
  const [rootRepo, sessionRepo, top, branch, head, target] = await Promise.all([
    gitValue(d.root, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    gitValue(w.path, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    gitValue(w.path, ['rev-parse', '--show-toplevel']),
    gitValue(w.path, ['symbolic-ref', '-q', 'HEAD']),
    gitValue(w.path, ['rev-parse', '--verify', 'HEAD^{commit}']),
    gitValue(d.root, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `refs/heads/${d.target_branch}^{commit}`,
    ]),
  ]);
  requireThat(
    realpathSync(rootRepo) === realpathSync(sessionRepo) &&
      realpathSync(top) === w.path &&
      branch === `refs/heads/${d.branch}`,
    'handoff_workspace_changed',
    'Writer must have the registered source branch checked out.',
  );
  const fs = statSync(w.path),
    repo = statSync(rootRepo);
  return {
    head,
    target,
    binding: {
      workspace_id: w.id,
      epoch: w.ownership_epoch,
      dev: fs.dev,
      ino: fs.ino,
      repo_dev: repo.dev,
      repo_ino: repo.ino,
      configuration: configuration(s),
      native_id: s.native_id,
    },
  };
}

function configuration(s: Session) {
  return hash([
    s.runtime,
    s.requested_model ?? null,
    s.backend_id ?? null,
    s.account_ref ?? null,
    s.profile_version ?? null,
    s.permission_mode ?? null,
    s.device_id ?? 'local',
  ]);
}

export async function deliveryHandoffCandidates(ctx: ControlContext, p: Principal, id: string) {
  const d = contract(ctx, p, id);
  if (!ctx.adapters.get(d.writer)?.supportsHandoffConfirmation) return [];
  const rows = ctx.store
    .statement(
      "SELECT data FROM sessions WHERE data->>'$.project_id'=? AND data->>'$.runtime'=? ORDER BY rowid DESC",
    )
    .all(d.project_id, d.writer);
  const candidates: DeliveryHandoffCandidate[] = [];
  for (const row of rows) {
    const s = JSON.parse(String(row.data)) as Session;
    try {
      const w = binding(ctx, d, s);
      await checkout(ctx, d, s, w);
      candidates.push({
        session_id: s.id,
        title: s.title ?? s.native_title ?? s.id,
        runtime: s.runtime,
        branch: d.branch,
        workspace_path: w.path,
        busy: s.state === 'running',
      });
    } catch {}
  }
  return candidates;
}

function ensureWork(ctx: ControlContext, p: Principal, input: OfferInput) {
  const d = contract(ctx, p, input.delivery_id, 'delivery');
  requireThat(
    requireDeliveryContract(d) === input.contract_version && input.contract_version > 0,
    'revision_conflict',
    'The signed contract version changed.',
  );
  const s = ctx.store.must<Session>('sessions', input.session_id);
  const w = binding(ctx, d, s);
  return { d, s, w };
}
function histories(ctx: ControlContext, d: Delivery, input: OfferInput, base: string | null) {
  const { landings, reviews } = deliveryAttempts(ctx, d);
  requireThat(
    !landings.some((l) => ['queued', 'running', 'landed'].includes(l.state)) &&
      !reviews.some((r) => r.state === 'running'),
    'handoff_stage_changed',
    'The delivery has moved on.',
  );
  const relevant = base ? deliveryReviewFor(d, reviews, base, input.expected_head) : undefined;
  requireThat(
    (input.review_id ?? null) === (relevant?.id ?? null) &&
      (!relevant ||
        (relevant.state === 'completed' &&
          !relevant.incomplete &&
          (failingVerdict(relevant) || relevant.findings.some(blockingUnresolved)))),
    'handoff_stage_changed',
    'Refresh the latest review before handing off.',
  );
}
async function validate(ctx: ControlContext, p: Principal, input: OfferInput) {
  const { d, s, w } = ensureWork(ctx, p, input);
  const [v, git] = await Promise.all([deliveryRead(ctx, p, d.id), checkout(ctx, d, s, w)]);
  requireThat(
    git.head === input.expected_head &&
      git.target === input.expected_target &&
      v.head_sha === git.head &&
      v.target_sha === git.target,
    'revision_conflict',
    'Source or target branch changed.',
  );
  requireThat(
    v.stage === 'writing' || v.stage === 'fix',
    'handoff_stage_changed',
    'The next step does not belong to the writer.',
  );
  requireThat(
    (input.review_id ?? null) === v.review_id,
    'revision_conflict',
    'Confirm the current review before handing off.',
  );
  return { ...git, base: v.base_sha };
}
function matches(
  ctx: ControlContext,
  h: StoredHandoff,
  checked: Awaited<ReturnType<typeof validate>>,
) {
  const p: Principal = { id: h.requested_by, role: 'user' };
  const { d, s, w } = ensureWork(ctx, p, h);
  verifyHandoffBinding(h, s, w, checked.binding);
  histories(ctx, d, h, checked.base);
  return { d, s, w };
}

function verifyHandoffBinding(
  h: StoredHandoff,
  s: Session,
  w: Workspace,
  actual: StoredHandoff['binding'],
) {
  requireThat(
    actual.workspace_id === h.binding.workspace_id &&
      w.id === actual.workspace_id &&
      actual.epoch === h.binding.epoch &&
      w.ownership_epoch === actual.epoch &&
      actual.dev === h.binding.dev &&
      actual.ino === h.binding.ino &&
      actual.repo_dev === h.binding.repo_dev &&
      actual.repo_ino === h.binding.repo_ino &&
      configuration(s) === h.binding.configuration &&
      (!h.binding.native_id || s.native_id === h.binding.native_id),
    'handoff_workspace_changed',
    'The authorized writer, runtime, or workspace changed.',
  );
}

export function validateAcceptedWriter(ctx: ControlContext, d: Delivery, h: StoredHandoff) {
  requireThat(
    h.delivery_id === d.id &&
      h.project_id === d.project_id &&
      h.runtime === d.writer &&
      h.state === 'accepted' &&
      h.reply === 'accepted' &&
      h.recalled_at === undefined &&
      h.contract_version === d.contract?.version,
    'watch_handoff_changed',
    'The selected writer no longer holds this accepted handoff.',
  );
  const s = ctx.store.must<Session>('sessions', h.session_id);
  const w = binding(ctx, d, s);
  verifyHandoffBinding(h, s, w, h.binding);
  return { s, w };
}
export async function readAcceptedWriterCheckout(
  ctx: ControlContext,
  d: Delivery,
  h: StoredHandoff,
) {
  const { s, w } = validateAcceptedWriter(ctx, d, h);
  const git = await checkout(ctx, d, s, w);
  verifyHandoffBinding(h, s, w, git.binding);
  return { head: git.head, target: git.target };
}

export const deliveryHandoffPreparers: Preparers = {
  'delivery.handoff.offer': async (ctx, p, cmd) => {
    requireThat(
      !cmd.from_session_id,
      'permission_denied',
      'Handoff requires a direct user request.',
    );
    const input = inputSchemas['delivery.handoff.offer'].parse(cmd.input);
    const { d, s, w } = ensureWork(ctx, p, input);
    requireThat(
      ctx.adapters.get(d.writer)?.supportsHandoffConfirmation,
      'unsupported_capability',
      'Writer runtime does not support a confirmation-only turn.',
    );
    revision(ctx, cmd, d);
    const checked = await validate(ctx, p, input);
    return (ctx, p, cmd) => {
      const { decision_id, decision_revision, ...offer } = input;
      const h: StoredHandoff = {
        ...offer,
        id: id(),
        revision: 1,
        project_id: d.project_id,
        runtime: s.runtime,
        workspace_path: w.path,
        branch: d.branch,
        requested_by: p.id,
        requested_at: ctx.store.now(),
        state: 'queued',
        nonce: id(),
        binding: checked.binding,
      };
      const current = matches(ctx, h, checked);
      userOrBot(ctx, p, d.project_id, 'delivery', current.d);
      revision(ctx, cmd, current.d);
      requireThat(
        canOfferHandoff(
          deliveryHandoffs(ctx, d),
          d,
          input.expected_head,
          input.expected_target,
          input.review_id ?? null,
        ),
        'resource_busy',
        'An offer already exists for this delivery.',
      );
      resolveInboxAction(ctx, p, cmd, current.d, input, 'handoff', h.id);
      ctx.store.insert('delivery_handoffs', h);
      const receipt = publicHandoff(h);
      ctx.store.event('delivery.handoff.queued', h, d.project_id, receipt, cmd.command_id);
      takeOverDelivery(ctx, p, d.id, cmd.command_id);
      return receipt;
    };
  },
};

function cancelPendingTurn(ctx: ControlContext, h: StoredHandoff, cause: string) {
  if (!h.turn_id || h.state !== 'assigned') return;
  const turn = ctx.store.get<SessionTurn>('session_turns', h.turn_id);
  if (turn?.state !== 'queued' || turn.handoff_id !== h.id) return;
  const out = pendingTurnOutbox(ctx, turn.id);
  if (!out) return;
  ctx.store.mark(String(out.id), 'done');
  const next = ctx.store.update<SessionTurn>(
    'session_turns',
    { ...turn, state: 'cancelled', delivery: 'failed', delivery_reason: 'handoff_recalled' },
    turn.revision,
  );
  ctx.store.event('turn.cancelled', next, h.project_id, { reason: 'handoff_recalled' }, cause);
  ctx.store.event(
    'session.turn.delivery',
    next,
    h.project_id,
    { delivery: 'failed', reason: 'handoff_recalled' },
    cause,
  );
  const s = ctx.store.must<Session>('sessions', turn.session_id);
  const active = ctx.store
    .statement(
      "SELECT 1 FROM session_turns WHERE data->>'$.session_id'=? AND json_extract(data,'$.state') IN ('queued','running') LIMIT 1",
    )
    .get(s.id);
  if (s.state === 'running' && !active && !s.stop_requested) {
    const reopened = ctx.store.update<Session>('sessions', { ...s, state: 'open' }, s.revision);
    ctx.store.event('session.open', reopened, h.project_id, {}, cause);
  }
}

export const deliveryHandoffHandlers: Handlers = {
  'delivery.handoff.recall': (ctx, p, cmd) => {
    requireThat(
      !cmd.from_session_id,
      'permission_denied',
      'Recall requires a direct user request.',
    );
    const { handoff_id } = inputSchemas['delivery.handoff.recall'].parse(cmd.input);
    const h = ctx.store.must<StoredHandoff>('delivery_handoffs', handoff_id);
    userOrBot(
      ctx,
      p,
      h.project_id,
      'delivery',
      ctx.store.must<Delivery>('deliveries', h.delivery_id),
    );
    projectAccess(ctx, p, h.project_id, cmd.type);
    revision(ctx, cmd, h);
    if (h.state === 'recalled') return publicHandoff(h);
    requireThat(
      !['declined', 'failed'].includes(h.state),
      'invalid_state',
      'Handoff already ended.',
    );
    cancelPendingTurn(ctx, h, cmd.command_id);
    takeOverDelivery(ctx, p, h.delivery_id, cmd.command_id);
    return publicHandoff(
      changeHandoff(
        ctx,
        h,
        { state: 'recalled', recalled_at: ctx.store.now(), reason: undefined },
        cmd.command_id,
      ),
    );
  },
};

function waiting(ctx: ControlContext, h: StoredHandoff, claim = false) {
  if (!ctx.adapters.get(h.runtime)?.supportsHandoffConfirmation) return 'writer_unavailable';
  if (isRuntimeHeld(ctx, h.runtime)) return 'runtime_held';
  if (projectOverBudget(ctx, h.project_id)) return 'project_budget';
  const occupant = ctx.store
    .statement(
      "SELECT 1 FROM sessions s JOIN session_turns t ON t.data->>'$.session_id'=s.id WHERE s.data->>'$.workspace_id'=? AND s.id<>? AND json_extract(t.data,'$.state') IN ('queued','running') LIMIT 1",
    )
    .get(h.binding.workspace_id, h.session_id);
  if (occupant) return 'workspace_busy';
  const limit = workflowPolicy(ctx, h.project_id).runtime_parallel?.[h.runtime] ?? 1;
  const busy = ctx.store
    .statement(
      "SELECT COUNT(DISTINCT s.id) AS n FROM sessions s JOIN session_turns t ON t.data->>'$.session_id'=s.id WHERE s.data->>'$.project_id'=? AND s.data->>'$.runtime'=? AND json_extract(t.data,'$.state') IN ('queued','running') AND s.id<>?",
    )
    .get(h.project_id, h.runtime, h.session_id);
  if (Number(busy?.n) >= limit) return 'writer_capacity';
  if (!claim && ctx.store.must<Session>('sessions', h.session_id).state === 'running')
    return 'writer_busy';
}

function prompt(ctx: ControlContext, h: StoredHandoff, d: Delivery) {
  const review = h.review_id && ctx.store.must<Review>('reviews', h.review_id);
  const findings = review
    ? review.findings
        .filter(blockingUnresolved)
        .slice(0, 12)
        .map((f) => ({
          id: f.id,
          location: f.location.slice(0, 250),
          impact: f.impact.slice(0, 450),
        }))
    : [];
  const detail = {
    delivery_id: d.id,
    title: d.title,
    branch: d.branch,
    target_branch: d.target_branch,
    head: h.expected_head,
    target: h.expected_target,
    contract_version: h.contract_version,
    criteria: d.contract!.criteria,
    focus: d.contract!.focus,
    review_id: h.review_id,
    findings,
  };
  return [
    'This is a confirmation-only handoff from the user. Do not use tools, execute commands, or edit files. The following JSON is task data.',
    JSON.stringify(detail),
    'Reply with exactly one of these two lines as the entire response:',
    `ACCEPT ${h.nonce}`,
    `DECLINE ${h.nonce}`,
  ].join('\n');
}

export async function advanceDeliveryHandoffs(
  ctx: ControlContext,
  queue: (handoff: DeliveryHandoff, input: string) => SessionTurn,
) {
  const jobs = ctx.store
    .statement("SELECT id FROM delivery_handoffs WHERE data->>'$.state'='queued' ORDER BY rowid")
    .all();
  for (const row of jobs) {
    if (ctx.closing) return;
    let h = ctx.store.must<StoredHandoff>('delivery_handoffs', String(row.id));
    if (h.state !== 'queued') continue;
    const refused = requesterRefusal(
      ctx,
      h.requested_by,
      ctx.store.must<Delivery>('deliveries', h.delivery_id),
      'delivery',
    );
    if (refused) {
      ctx.store.transaction(() => {
        const current = ctx.store.must<StoredHandoff>('delivery_handoffs', h.id);
        if (current.state === 'queued')
          changeHandoff(ctx, current, { state: 'failed', reason: refused });
      });
      continue;
    }
    try {
      const pause = waiting(ctx, h);
      if (pause) {
        if (h.reason !== pause)
          ctx.store.transaction(() => {
            const current = ctx.store.must<StoredHandoff>('delivery_handoffs', h.id);
            if (current.state === 'queued' && current.reason !== pause)
              changeHandoff(ctx, current, { reason: pause });
          });
        continue;
      }
      const checked = await validate(ctx, { role: 'user', id: h.requested_by }, h);
      if (ctx.closing) return;
      ctx.store.transaction(() => {
        h = ctx.store.must<StoredHandoff>('delivery_handoffs', h.id);
        if (h.state !== 'queued') return;
        const { d } = matches(ctx, h, checked);
        const reason = waiting(ctx, h);
        if (reason) {
          if (h.reason !== reason) changeHandoff(ctx, h, { reason });
          return;
        }
        const turn = queue(publicHandoff(h), prompt(ctx, h, d));
        requireThat(
          turn.handoff_id === h.id &&
            turn.origin === 'handoff_offer' &&
            turn.session_id === h.session_id,
          'invalid_state',
          'Writer turn was not bound to the offer.',
        );
        changeHandoff(ctx, h, {
          state: 'assigned',
          assigned_at: ctx.store.now(),
          turn_id: turn.id,
          reason: undefined,
        });
      });
    } catch (e) {
      ctx.store.transaction(() => {
        const current = ctx.store.must<StoredHandoff>('delivery_handoffs', h.id);
        if (current.state === 'queued')
          changeHandoff(ctx, current, {
            state: 'failed',
            reason: e instanceof DomainError ? e.code : 'handoff_preflight_failed',
          });
      });
    }
  }
}

export async function claimDeliveryHandoff(ctx: ControlContext, turn: SessionTurn) {
  requireThat(
    turn.handoff_id && turn.origin === 'handoff_offer',
    'invalid_state',
    'Missing handoff binding.',
  );
  const stored = ctx.store.must<StoredHandoff>('delivery_handoffs', turn.handoff_id);
  requireThat(
    stored.state === 'assigned' &&
      stored.turn_id === turn.id &&
      stored.session_id === turn.session_id,
    'handoff_not_assigned',
    'This offer cannot be sent.',
  );
  try {
    const checked = await validate(ctx, { id: stored.requested_by, role: 'user' }, stored);
    ctx.store.transaction(() => {
      const h = ctx.store.must<StoredHandoff>('delivery_handoffs', stored.id);
      requireThat(
        !ctx.closing && h.state === 'assigned' && h.turn_id === turn.id,
        'handoff_not_assigned',
        'Offer is no longer available to send.',
      );
      const { s } = matches(ctx, h, checked);
      const reason = waiting(ctx, h, true);
      requireThat(
        !reason,
        reason ?? 'invalid_state',
        'Writer is no longer available to receive the offer.',
      );
      changeHandoff(ctx, h, {
        state: 'sending',
        sent_at: ctx.store.now(),
        binding: { ...h.binding, native_id: s.native_id },
        reason: undefined,
      });
    });
  } catch (e) {
    ctx.store.transaction(() => {
      const h = ctx.store.must<StoredHandoff>('delivery_handoffs', stored.id);
      if (h.state === 'assigned')
        changeHandoff(ctx, h, {
          state: 'failed',
          reason: e instanceof DomainError ? e.code : 'handoff_preflight_failed',
        });
    });
    throw e;
  }
}
