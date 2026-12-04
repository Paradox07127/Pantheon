import { realpathOr } from '@pantheon/adapters';
import path from 'node:path';
import {
  id,
  requireThat,
  type BotCapability,
  type Delivery,
  type Landing,
  type Principal,
  type Project,
  type Review,
} from '@pantheon/domain';
import {
  inputSchemas,
  type DeliveryView,
  type DeliveryReviewAttempt,
  type DeliveryLandingAttempt,
} from '@pantheon/protocol';
import {
  liveProject,
  gitFolderAsync,
  insert,
  revision,
  userOnly,
  type ControlContext,
  type Handlers,
  type Preparers,
} from './context.js';
import { userOrBot } from './bots.js';
import { runGit } from './git.js';
import { deliveryContractVersion, deliveryContractView } from './delivery-contract.js';
import { canOfferHandoff, deliveryHandoffs } from './delivery-handoff-state.js';
import { deliveryWatches } from './delivery-watch-state.js';
import { recordDeliveryHead } from './delivery-attention.js';
import { commitOf, mergeBase } from './merge-preview.js';
import { blockingUnresolved, failingVerdict, passingReviewers } from './review-verdict.js';

function projectFor(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  capability: BotCapability = 'read',
) {
  userOrBot(ctx, p, projectId, capability);
  return liveProject(ctx, p, projectId, 'project.deliveries');
}

const canonicalRoot = (root: string) =>
  path.isAbsolute(root) ? realpathOr(root, undefined) : undefined;

function projectRoot(project: Project, named: string) {
  const root = canonicalRoot(named);
  requireThat(
    root && project.roots.includes(root),
    'scope_violation',
    'Delivery root must be a registered root of this project',
  );
  return root;
}

export function deliveryFor(
  ctx: ControlContext,
  p: Principal,
  id: string,
  projectId: string,
  root: string,
): Delivery {
  const project = projectFor(ctx, p, projectId);
  const delivery = ctx.store.must<Delivery>('deliveries', id);
  requireThat(
    delivery.project_id === project.id && delivery.root === projectRoot(project, root),
    'scope_violation',
    'Delivery belongs to a different project or root',
  );
  return delivery;
}

async function validBranch(root: string, branch: string) {
  requireThat(
    !branch.startsWith('-') &&
      !branch.startsWith('refs/') &&
      branch !== 'HEAD' &&
      branch !== '@' &&
      !branch.includes('\0'),
    'invalid_input',
    'Choose a local branch by its short name',
  );
  const checked = await runGit(root, ['check-ref-format', `refs/heads/${branch}`], undefined, true);
  requireThat(checked.exit_code === 0, 'invalid_input', 'Invalid local branch name');
  return commitOf(root, `refs/heads/${branch}`);
}

export const deliveryPreparers: Preparers = {
  'delivery.read': async (ctx, p, command) => {
    const { delivery_id } = inputSchemas['delivery.read'].parse(command.input);
    const view = await deliveryRead(ctx, p, delivery_id);
    return () => view;
  },
  'delivery.create': async (ctx, p, command) => {
    const { criteria, ...input } = inputSchemas['delivery.create'].parse(command.input);
    const project = projectFor(ctx, p, input.project_id, 'delivery');
    revision(ctx, command);
    const root = projectRoot(project, input.root);
    requireThat(await gitFolderAsync(root), 'invalid_input', 'Choose the root of a Git checkout');
    requireThat(
      input.writer !== input.reviewer,
      'invalid_input',
      'Choose different writer and reviewer runtimes',
    );
    requireThat(
      input.branch !== input.target_branch,
      'invalid_input',
      'Choose different source and target branches',
    );
    requireThat(
      ctx.adapters.has(input.writer) && ctx.adapters.has(input.reviewer),
      'unsupported_capability',
      'Choose registered writer and reviewer runtimes',
    );
    const [head, target] = await Promise.all([
      validBranch(root, input.branch),
      validBranch(root, input.target_branch),
    ]);
    requireThat(
      await mergeBase(root, target, head),
      'invalid_input',
      'The branches have no common history',
    );
    return (ctx, p, command) => {
      projectRoot(projectFor(ctx, p, input.project_id, 'delivery'), root);
      const bot = userOrBot(ctx, p, input.project_id, 'delivery');
      if (bot)
        requireThat(
          !ctx.store
            .statement(
              `SELECT d.id FROM deliveries d WHERE d.data->>'$.project_id'=? AND d.data->>'$.root'=? AND d.data->>'$.branch'=?
               AND NOT EXISTS (SELECT 1 FROM landings l WHERE l.data->>'$.delivery_id'=d.id AND l.data->>'$.state'='landed') LIMIT 1`,
            )
            .get(input.project_id, root, input.branch),
          'invalid_state',
          `Branch ${input.branch} already has a delivery that has not landed`,
        );
      const created_at = ctx.store.now();
      return insert<Delivery>(
        ctx,
        'deliveries',
        {
          ...input,
          root,
          id: id(),
          revision: 1,
          created_at,
          ...(bot && { owner_bot_id: bot.id }),
          ...(criteria && {
            contract: {
              version: 1,
              criteria,
              ...(input.focus && { focus: input.focus }),
              revised_at: created_at,
            },
          }),
        },
        'delivery.created',
        project.id,
        command.command_id,
      );
    };
  },
};

export const deliveryHandlers: Handlers = {
  'delivery.hand_back': (ctx, p, command) => {
    userOnly(p);
    requireThat(
      !command.from_session_id,
      'permission_denied',
      'Handing work back requires a direct user request.',
    );
    const { delivery_id } = inputSchemas['delivery.hand_back'].parse(command.input);
    const delivery = ctx.store.must<Delivery>('deliveries', delivery_id);
    liveProject(ctx, p, delivery.project_id, command.type);
    revision(ctx, command, delivery);
    if (delivery.taken_over_at === undefined) return delivery;
    const { taken_over_at: _takenOver, ...rest } = delivery;
    const next = ctx.store.update<Delivery>('deliveries', rest, delivery.revision);
    ctx.store.event(
      'delivery.handed_back',
      next,
      next.project_id,
      { delivery_id: next.id, bot_id: next.owner_bot_id },
      command.command_id,
    );
    return next;
  },
};

export function deliveryAttempts(ctx: ControlContext, delivery: Delivery) {
  const rows = <T extends Review | Landing>(table: 'reviews' | 'landings') =>
    ctx.store
      .statement(
        `SELECT data FROM ${table} WHERE data->>'$.delivery_id'=? AND data->>'$.project_id'=? ORDER BY rowid DESC`,
      )
      .all(delivery.id, delivery.project_id)
      .map((row) => JSON.parse(row.data as string) as T);
  return { reviews: rows<Review>('reviews'), landings: rows<Landing>('landings') };
}

export function deliveryReviewFor(
  delivery: Delivery,
  reviews: Review[],
  base: string,
  head: string,
) {
  const latest = reviews.find(
    (r) =>
      r.delivery_id === delivery.id &&
      r.project_id === delivery.project_id &&
      (r.delivery_contract_version ?? 0) === deliveryContractVersion(delivery) &&
      r.range?.source === delivery.root &&
      r.range.from_sha === base &&
      r.range.to_sha === head,
  );
  return latest && fullReview(delivery, latest, delivery.focus) ? latest : undefined;
}

function fullReview(delivery: Delivery, review: Review, focus: string | undefined) {
  return (
    review.range?.source === delivery.root &&
    review.refs !== undefined &&
    !review.refs.paths &&
    !review.refs.exclude_deleted &&
    review.refs.focus === focus &&
    review.runtimes.length === 1 &&
    review.runtimes[0] === delivery.reviewer
  );
}

function summary(review: Review, delivery: Delivery): DeliveryReviewAttempt {
  const current = (review.delivery_contract_version ?? 0) === deliveryContractVersion(delivery);
  return {
    id: review.id,
    ...(review.workflow_strategy && { workflow_strategy: review.workflow_strategy }),
    ...(review.delivery_contract_version !== undefined && {
      contract_version: review.delivery_contract_version,
    }),
    state: review.state,
    started_at: review.started_at ?? null,
    ended_at: review.ended_at ?? null,
    base_sha: review.range?.from_sha ?? null,
    head_sha: review.range?.to_sha ?? null,
    runtimes: review.runtimes,
    verdicts: review.verdicts ?? [],
    incomplete: review.incomplete ?? null,
    blocking_findings: review.findings.filter(blockingUnresolved).length,
    complete_pass:
      fullReview(delivery, review, current ? delivery.focus : review.refs?.focus) &&
      passingReviewers(review).includes(delivery.reviewer),
  };
}

function landingSummary(row: Landing): DeliveryLandingAttempt {
  return {
    id: row.id,
    ...(row.delivery_contract_version !== undefined && {
      contract_version: row.delivery_contract_version,
    }),
    review_id: row.delivery_review_id ?? null,
    state: row.state,
    queued_at: row.queued_at ?? null,
    started_at: row.started_at ?? null,
    ended_at: row.finished_at ?? null,
    head_sha: row.source_head_sha ?? null,
    target_sha: row.delivery_target_sha ?? null,
    to_sha: row.to_sha ?? null,
    reason: row.reason ?? null,
    gate_results: row.gate_results ?? [],
    gate_started_at: row.gate_started_at ?? null,
    gate_finished_at: row.gate_finished_at ?? null,
  };
}

export async function buildDeliveryView(
  ctx: ControlContext,
  project: Project,
  delivery: Delivery,
): Promise<DeliveryView> {
  const { reviews, landings } = deliveryAttempts(ctx, delivery);
  const handoffs = deliveryHandoffs(ctx, delivery);
  const watches = deliveryWatches(ctx, delivery);
  const armed = watches.find((w) => w.state === 'armed');
  const result: DeliveryView = {
    watches,
    handoffs,
    ...deliveryContractView(ctx, delivery),
    head_sha: null,
    target_sha: null,
    base_sha: null,
    stage: 'unavailable',
    next_actor: 'user',
    can_review: false,
    can_land: false,
    review_id: null,
    reason: null,
    reviews: reviews.map((review) => summary(review, delivery)),
    landings: landings.map(landingSummary),
  };
  const at = (
    stage: DeliveryView['stage'],
    next_actor: string | null,
    reason: string | null = null,
  ) => {
    const writerStage = stage === 'writing' || stage === 'fix';
    const owner = writerStage
      ? handoffs.find(
          (h) =>
            h.runtime === delivery.writer &&
            h.contract_version === delivery.contract?.version &&
            h.expected_head === result.head_sha &&
            h.expected_target === result.target_sha &&
            (h.review_id ?? null) === result.review_id,
        )
      : undefined;
    const hasWriter =
      owner && ['queued', 'assigned', 'sending', 'delivered', 'accepted'].includes(owner.state);
    return {
      ...result,
      stage,
      next_actor:
        armed && ['writing', 'fix', 'review'].includes(stage)
          ? 'pantheon'
          : owner && !hasWriter
            ? 'user'
            : next_actor,
      next_session_id: !armed && hasWriter ? owner.session_id : null,
      can_arm_watch: Boolean(
        !armed &&
        owner &&
        owner.id === handoffs[0]?.id &&
        owner.state === 'accepted' &&
        owner.reply === 'accepted' &&
        owner.recalled_at === undefined &&
        delivery.contract?.accepted &&
        !ctx.store
          .statement(
            "SELECT id FROM delivery_dispatches WHERE data->>'$.delivery_id'=? AND data->>'$.state' IN ('queued','dispatched','acknowledged') LIMIT 1",
          )
          .get(delivery.id),
      ),
      reason,
      can_offer_handoff: Boolean(
        delivery.contract?.accepted &&
        writerStage &&
        result.head_sha &&
        result.target_sha &&
        canOfferHandoff(handoffs, delivery, result.head_sha, result.target_sha, result.review_id),
      ),
    };
  };
  const landed = landings.find(
    (row) => row.state === 'landed' && row.source_head_sha && row.to_sha,
  );
  const landing = landings.find((row) => row.state === 'queued' || row.state === 'running');
  if (landed || landing) {
    const receipt = (landed ?? landing)!;
    result.head_sha = receipt.source_head_sha ?? null;
    result.target_sha = receipt.delivery_target_sha ?? null;
    const review = reviews.find((r) => r.id === receipt.delivery_review_id);
    result.base_sha = review?.range?.from_sha ?? null;
    result.review_id = review?.id ?? null;
    return landed ? at('landed', null) : at('landing', 'pantheon');
  }
  if (
    !project.roots.includes(delivery.root) ||
    canonicalRoot(delivery.root) !== delivery.root ||
    !(await gitFolderAsync(delivery.root))
  )
    return at('unavailable', 'user', 'project_root_unavailable');
  const headRef = `refs/heads/${delivery.branch}`,
    targetRef = `refs/heads/${delivery.target_branch}`;
  const bounds = { timeout_ms: 5000 };
  const resolve = (ref: string) =>
    runGit(
      delivery.root,
      ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
      undefined,
      true,
      bounds,
    );
  try {
    const [head, target, checkout] = await Promise.all([
      resolve(headRef),
      resolve(targetRef),
      runGit(delivery.root, ['symbolic-ref', '-q', 'HEAD'], undefined, true, bounds),
    ]);
    if (head.exit_code === 0) result.head_sha = head.stdout.toString().trim();
    if (result.head_sha) recordDeliveryHead(ctx, delivery.id, result.head_sha);
    if (target.exit_code === 0) result.target_sha = target.stdout.toString().trim();
    if (!result.head_sha)
      return at(
        'unavailable',
        'user',
        head.exit_code === 1 ? 'source_branch_unavailable' : 'git_unavailable',
      );
    if (!result.target_sha)
      return at(
        'unavailable',
        'user',
        target.exit_code === 1 ? 'target_branch_unavailable' : 'git_unavailable',
      );
    result.base_sha =
      (await mergeBase(delivery.root, result.target_sha, result.head_sha, bounds)) ?? null;
    if (!result.base_sha) return at('unavailable', 'user', 'unrelated_history');
    if (delivery.contract && !delivery.contract.accepted)
      return at('blocked', 'user', 'delivery_contract_unaccepted');
    if (result.base_sha === result.head_sha)
      return reviews.length || landings.length
        ? at('blocked', 'user', 'head_in_target_without_landing')
        : at('writing', delivery.writer, 'no_committed_changes');
    const difference = await runGit(
      delivery.root,
      ['diff', '--quiet', result.base_sha, result.head_sha, '--'],
      undefined,
      true,
      bounds,
    );
    if (difference.exit_code === 0) return at('writing', delivery.writer, 'no_changed_files');
    if (difference.exit_code !== 1) return at('unavailable', 'user', 'git_unavailable');
    const review = deliveryReviewFor(delivery, reviews, result.base_sha, result.head_sha);
    result.review_id = review?.id ?? null;
    const runningReview = reviews.find((r) => r.state === 'running');
    if (runningReview) {
      result.review_id = runningReview.id;
      if ((runningReview.delivery_contract_version ?? 0) !== deliveryContractVersion(delivery))
        return at('reviewing', delivery.reviewer, 'reviewing_previous_contract');
      return at(
        'reviewing',
        delivery.reviewer,
        runningReview.range?.from_sha === result.base_sha &&
          runningReview.range?.to_sha === result.head_sha
          ? null
          : 'reviewing_previous_range',
      );
    }
    result.can_review = true;
    if (!review) {
      const sameRange = reviews.filter(
        (r) => r.range?.from_sha === result.base_sha && r.range.to_sha === result.head_sha,
      );
      if (
        sameRange.length &&
        sameRange.every(
          (r) => (r.delivery_contract_version ?? 0) !== deliveryContractVersion(delivery),
        )
      )
        return at('review', delivery.reviewer, 'delivery_contract_changed');
      return at(
        'review',
        delivery.reviewer,
        sameRange.length
          ? 'full_review_required'
          : reviews.length
            ? 'new_commits_need_review'
            : null,
      );
    }
    if (review.state === 'failed') return at('review', delivery.reviewer, 'review_failed');
    if (review.incomplete) return at('review', delivery.reviewer, 'review_incomplete');
    if (!passingReviewers(review).includes(delivery.reviewer)) {
      if (failingVerdict(review) || review.findings.some(blockingUnresolved))
        return at('fix', delivery.writer, 'review_changes_requested');
      return at('review', delivery.reviewer, 'review_incomplete');
    }
    if (checkout.exit_code === 1) return at('blocked', 'user', 'detached_head');
    if (checkout.exit_code !== 0) return at('unavailable', 'user', 'git_unavailable');
    if (checkout.stdout.toString().trim() !== targetRef)
      return at('blocked', 'user', 'checkout_target');
    if (!project.gates?.[delivery.root]?.some((cmd) => cmd.enabled !== false))
      return at('blocked', 'user', 'no_gate_commands');
    const busy = ctx.store
      .statement(
        "SELECT 1 FROM landings WHERE data->>'$.root'=? AND data->>'$.branch' IN (?, ?) AND data->>'$.state' IN ('queued','running') LIMIT 1",
      )
      .get(delivery.root, delivery.branch, headRef);
    if (busy) return at('blocked', 'user', 'landing_already_running');
    result.can_land = true;
    const last = landings[0];
    if (
      last &&
      (last.delivery_contract_version ?? 0) === deliveryContractVersion(delivery) &&
      last.source_head_sha === result.head_sha &&
      last.delivery_target_sha === result.target_sha
    ) {
      if (last.state === 'blocked') {
        const codeFailed =
          last.reason === 'gate_failed' &&
          last.gate_results?.some((step) => step.failure_class === 'code');
        return at(
          'blocked',
          codeFailed ? delivery.writer : 'user',
          last.reason ?? 'landing_blocked',
        );
      }
      if (last.state === 'no_changes') return at('blocked', 'user', 'landing_no_changes');
    }
    return at('land', 'user');
  } catch {
    return at('unavailable', 'user', 'git_unavailable');
  }
}

export function projectDeliveries(ctx: ControlContext, p: Principal, id: string) {
  return readProjectDeliveries(ctx, projectFor(ctx, p, id));
}

export async function readProjectDeliveries(ctx: ControlContext, project: Project, limit = -1) {
  const rows = ctx.store
    .statement(
      "SELECT data FROM deliveries WHERE data->>'$.project_id'=? ORDER BY rowid DESC LIMIT ?",
    )
    .all(project.id, limit);
  const result: DeliveryView[] = [];
  const batchSize = 4;
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batch = rows.slice(offset, offset + batchSize);
    result.push(
      ...(await Promise.all(
        batch.map((row) =>
          buildDeliveryView(ctx, project, JSON.parse(row.data as string) as Delivery),
        ),
      )),
    );
  }
  return result;
}

export function deliveryRead(ctx: ControlContext, p: Principal, id: string) {
  const delivery = ctx.store.must<Delivery>('deliveries', id);
  return buildDeliveryView(ctx, projectFor(ctx, p, delivery.project_id), delivery);
}
