import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  DomainError,
  id,
  requireThat,
  type EffortLevel,
  type Principal,
  type Project,
  type Review,
  type ReviewFinding,
  type ReviewMetrics,
  type Session,
  type SessionTurn,
  type Workspace,
} from '@pantheon/domain';
import { inputSchemas, type Command, type RuntimeStatus } from '@pantheon/protocol';
import { readBoundedSync, textLimit } from './files.js';
import { runtime } from './admission.js';
import {
  insert,
  inside,
  checkedPath,
  projectAccess,
  projectFolder,
  projectFolders,
  resolvedPath,
  revision,
  sessionPrincipal,
  userOnly,
  type ControlContext,
  type Handler,
  type Handlers,
} from './context.js';
import { sessionDefaults } from './user-config.js';
import { gitFailure, runGit } from './git.js';
import { git } from './source-git.js';
import type { CommitRange } from './folder-changes.js';
import { commitOf, mergeBase } from './merge-preview.js';
import { sessionGoal, sessionRangeAsync, type DiffRange } from './landing-diff.js';
import { confirmTermination } from './process.js';
import type { WrittenState } from './non-writer-audit.js';
import { closeReconciledSession } from './session.js';
import { assertManagedLocation } from './protection.js';
import { notifySession } from './session-wake.js';
import { deliveryAttempts, deliveryFor } from './delivery.js';
import { requireDeliveryContract } from './delivery-contract.js';
import { reviewExperimentContext } from './review-experiment.js';
import {
  reserveReviewStrategy,
  reviewerSettings,
  selectReviewStrategy,
} from './review-strategy-adoption.js';
import {
  markReviewDispatched,
  requireReviewDispatch,
  verifyWatchCheckout,
} from './delivery-dispatch.js';
import { blockingUnresolved, failingVerdict, passingReviewers } from './review-verdict.js';

export const REVIEW_WALL_TIME_MS = 2 * 60 * 60 * 1000;
const REVIEW_MAX_ROUNDS = 3;
const reviewInstruction = `Review these changes against the task goal. Record each problem with review_finding; quote the diff exactly; record one only for a problem in the change. The project's gate runs the commands the goal lists under "Done when" once the change lands, so judge from the code and tests whether the change meets each item; do not fail or block for lack of run results. End the review with one review_verdict call, pass or fail, with a summary of what you checked.`;
const rangeInstruction = `${reviewInstruction} Write each finding's location as path:line in the changed file. The checkout in your working directory may not be the reviewed head; changes.diff is the reviewed code.`;
const focusPart = (focus: string | undefined) =>
  focus === undefined ? '' : `Review focus:\n${focus}\n\n`;
const ARTIFACT = 'changes.diff';
const FINDING_PLACE = /^(.+?):(\d+)(?:-(\d+))?$/;

function reviewTarget(ctx: ControlContext, principal: Principal, command: Command) {
  const input = inputSchemas['review.request'].parse(command.input);
  const session = ctx.store.must<Session>('sessions', input.session_id);
  projectAccess(ctx, principal, session.project_id, command.type);
  revision(ctx, command);
  userOnly(principal);
  return { input, session, goal: sessionGoal(ctx, session) };
}

function finalOutput(ctx: ControlContext, sessionId: string, turnId: string): string {
  const rows = ctx.store.db
    .prepare(
      "SELECT kind, payload ->> '$.text' AS text FROM events WHERE aggregate_id=? AND kind IN ('agent.message.delta', 'agent.tool.started') AND payload ->> '$.turn_id'=? ORDER BY sequence",
    )
    .all(sessionId, turnId) as { kind: string; text: string | null }[];
  let reply = '';
  for (const row of rows) reply = row.kind === 'agent.tool.started' ? '' : reply + (row.text ?? '');
  return reply.trim();
}

function admittedReviewer(ctx: ControlContext, name: string): boolean {
  try {
    return runtime(ctx, name, 'reviewer').report.version !== 'unprobed';
  } catch (error) {
    if (error instanceof DomainError) return false;
    throw error;
  }
}

export function requireCrossReview(
  ctx: ControlContext,
  session: Session,
  runtimes: string[],
  statuses: RuntimeStatus[],
) {
  const unavailable = (status: RuntimeStatus | undefined) => {
    if (status?.enabled === false) return 'disabled';
    if (!status?.installed) return 'not installed';
    if (status.version_ok === false) return 'unsupported version';
    if (status.auth.state === 'logged_out' || status.auth.state === 'unsupported_channel')
      return status.auth.reason || status.auth.state.replace('_', ' ');
    if (status.connection?.connected === false || status.handshake === false)
      return status.connection?.reason || 'disconnected';
    if (
      status.quota?.windows.some(
        (window) =>
          window.used_percent >= 100 &&
          (window.resets_at === undefined || window.resets_at > ctx.store.now()) &&
          window.window !== 'seven_day_opus' &&
          window.window !== 'seven_day_sonnet',
      )
    )
      return 'over quota';
    if (!admittedReviewer(ctx, status.runtime)) return 'cannot run as a reviewer';
  };
  const writerMayReview =
    reviewerRuntime(ctx, session.project_id, session.runtime) === session.runtime ||
    statuses.every((status) => status.runtime === session.runtime || unavailable(status));
  const reason = (status: RuntimeStatus | undefined) =>
    unavailable(status) ??
    (status!.runtime === session.runtime && !writerMayReview
      ? 'same runtime as the writer'
      : undefined);
  const refused = runtimes.flatMap((name) => {
    const why = reason(statuses.find((status) => status.runtime === name));
    return why ? [`${name}: ${why}`] : [];
  });
  if (!refused.length) return;
  const available = statuses.filter((status) => !reason(status)).map((status) => status.runtime);
  throw new DomainError(
    'invalid_input',
    `Cannot request review from ${refused.join(', ')}. ${available.length ? `Can review now: ${available.join(', ')}.` : 'None can review now. Tell the user.'}`,
  );
}

export async function sessionChanges(ctx: ControlContext, session: Session) {
  const range = await sessionRangeAsync(ctx, session);
  requireThat(
    range.from_sha !== range.to_sha,
    'invalid_state',
    'No committed changes to review; commit the changes first',
  );
  const source = checkedPath(
    ctx,
    ctx.store.must<Project>('projects', session.project_id),
    range.source,
  );
  return { range, diff: await reviewPatches(source, range.segments ?? [range]) };
}

async function reviewPatches(
  root: string,
  ranges: CommitRange[],
  filter: string[] = [],
  paths: string[] = [],
) {
  const patches: Buffer[] = [];
  for (const segment of ranges) {
    const diff = await runGit(
      root,
      ['diff', '--no-color', ...filter, segment.from_sha, segment.to_sha, ...paths],
      undefined,
      true,
    );
    requireThat(diff.exit_code === 0, 'git_failed', gitFailure(diff, false));
    patches.push(diff.stdout);
  }
  return Buffer.concat(patches);
}

export function requireNoRunningReviewer(
  ctx: ControlContext,
  session: Session,
  runtimes: string[],
) {
  const duplicate = ctx.store
    .list<Review>('reviews')
    .find(
      (review) =>
        review.session_id === session.id &&
        review.state === 'running' &&
        review.runtimes.some((name) => runtimes.includes(name)),
    );
  requireThat(!duplicate, 'resource_busy', 'A requested reviewer is already reviewing this worker');
}

function reviewsSinceLanding(
  ctx: ControlContext,
  sessionId: string,
  reviews = ctx.store.list<Review>('reviews'),
): Review[] {
  const landed = ctx.store
    .statement(
      "SELECT MAX(sequence) AS sequence FROM events WHERE aggregate_id=? AND kind='session.merged'",
    )
    .get(sessionId) as { sequence: number | null };
  const requestedBefore = ctx.store.statement(
    "SELECT 1 FROM events WHERE aggregate_id=? AND kind='review.requested' AND sequence<? LIMIT 1",
  );
  return reviews.filter(
    (review) =>
      review.session_id === sessionId &&
      !(landed.sequence !== null && requestedBefore.get(review.id, landed.sequence)),
  );
}

function failedReviewNotice(round: number): string {
  return round >= REVIEW_MAX_ROUNDS
    ? 'report_ready is refused and the review round limit is reached; tell the user.'
    : 'report_ready is refused until a later review completes with a full result.';
}

function failedReview(review: Review): boolean {
  return review.state === 'failed' || (review.state === 'completed' && !!review.incomplete);
}

function overlapped(ctx: ControlContext, earlier: Review, later: Review): boolean {
  return Boolean(
    ctx.store
      .statement(
        `SELECT 1 FROM events AS finish JOIN events AS request ON request.sequence < finish.sequence
         WHERE finish.aggregate_id=? AND finish.kind IN ('review.completed','review.failed')
           AND request.aggregate_id=? AND request.kind='review.requested' LIMIT 1`,
      )
      .get(earlier.id, later.id),
  );
}

function unresolvedRejection(ctx: ControlContext, reviews: Review[]) {
  let laterPass: Review | undefined;
  for (let index = reviews.length - 1; index >= 0; index--) {
    const review = reviews[index]!;
    if (review.state === 'running') continue;
    const fail = failingVerdict(review);
    if (fail && (!laterPass || overlapped(ctx, review, laterPass)))
      return { review_id: review.id, runtime: fail.runtime, summary: fail.summary, at: fail.at };
    if (!laterPass && passingReviewers(review).length) laterPass = review;
  }
}

export function currentReviewRejection(ctx: ControlContext, sessionId: string, reviews: Review[]) {
  if (reviews.some(failingVerdict))
    return unresolvedRejection(ctx, reviewsSinceLanding(ctx, sessionId, reviews));
}

function verdictRefusal(ctx: ControlContext, reviews: Review[]): string | undefined {
  const rejection = unresolvedRejection(ctx, reviews);
  if (!rejection) return;
  const next =
    reviews.length >= REVIEW_MAX_ROUNDS
      ? 'The review round limit is reached. Tell the user.'
      : 'Address the rejection and call request_review. Each reviewer must return a passing verdict.';
  return `report_ready is refused. Review ${rejection.review_id} has a fail verdict from ${rejection.runtime}. ${next}`;
}

export function openBlockingFinding(ctx: ControlContext, sessionId: string) {
  return firstBlockingFinding(ctx, reviewsSinceLanding(ctx, sessionId));
}

function firstBlockingFinding(
  ctx: ControlContext,
  reviews: Review[],
): { review: Review; finding: ReviewFinding } | undefined {
  const clean = reviews.findLastIndex(
    (each) => each.state === 'completed' && !each.incomplete && !failingVerdict(each),
  );
  for (const [index, review] of reviews.entries()) {
    const finding = review.findings.find(blockingUnresolved);
    if (finding && (index >= clean || overlapped(ctx, review, reviews[clean]!)))
      return { review, finding };
  }
}

export function latestReviewForEvidence(
  ctx: ControlContext,
  reviews: Review[],
): Review | undefined {
  if (
    reviews.some((review) => review.state === 'running') ||
    firstBlockingFinding(ctx, reviews) ||
    unresolvedRejection(ctx, reviews)
  )
    return;
  return reviews.at(-1);
}

export function requireNoBlockingReview(ctx: ControlContext, sessionId: string): void {
  const reviews = reviewsSinceLanding(ctx, sessionId);
  requireThat(
    !reviews.some((review) => review.state === 'running'),
    'review_running',
    'A review of this work is still running; wait for its result before report_ready',
  );
  requireThat(
    !firstBlockingFinding(ctx, reviews),
    'review_blocking_open',
    'A review of this work has open blocking findings; fix them and request another review first',
  );
  const latest = reviews.findLast((review) => review.state !== 'running');
  requireThat(
    !latest || !failedReview(latest),
    'review_failed',
    failedReviewNotice(reviews.length),
  );
  const refusal = verdictRefusal(ctx, reviews);
  if (refusal) throw new DomainError('review_verdict_failed', refusal);
}

export function startSessionReview(
  ctx: ControlContext,
  session: Session,
  runtimes: string[],
  options: {
    cause: string;
    goal: string;
    changes: Awaited<ReturnType<typeof sessionChanges>>;
    notify_session_id?: string;
    fallback?: string[];
    focus?: string;
  },
): Review {
  const round = reviewsSinceLanding(ctx, session.id).length + 1;
  requireThat(
    round <= REVIEW_MAX_ROUNDS,
    'invalid_state',
    `Code review limit reached: at most ${REVIEW_MAX_ROUNDS} rounds per reviewed session (${session.id}).`,
  );
  const { diff, range } = options.changes;
  return startReview(ctx, session.project_id, runtimes, {
    round,
    cause: options.cause,
    prompt: `${reviewInstruction}\n\nTask goal:\n${options.goal}\n\n${focusPart(options.focus)}Changes:\n${diff.toString('utf8')}`,
    artifact: diff,
    session_id: session.id,
    notify_session_id: options.notify_session_id,
    range,
    fallback: options.fallback,
  });
}

export function prepareReviewRequest(
  ctx: ControlContext,
  principal: Principal,
  command: Command,
): Promise<Handler> {
  const { session } = reviewTarget(ctx, principal, command);
  return (async () => {
    const changes = await sessionChanges(ctx, session);
    return (ctx: ControlContext, principal: Principal, command: Command) => {
      const { input, session, goal } = reviewTarget(ctx, principal, command);
      const review = startSessionReview(ctx, session, input.runtimes, {
        cause: command.command_id,
        goal,
        changes,
        fallback: input.fallback,
      });
      return { ...review, review_id: review.id };
    };
  })();
}

export function projectAtRoot(
  ctx: ControlContext,
  principal: Principal,
  named: string,
  action: string,
) {
  let root = '';
  try {
    root = realpathSync(named);
  } catch {}
  const project = ctx.store
    .list<Project>('projects')
    .find((candidate) => candidate.removed_at === undefined && candidate.roots.includes(root));
  requireThat(project, 'not_found', `${named} is not a project root`);
  projectAccess(ctx, principal, project.id, action);
  return { root, project };
}

function rangeTarget(ctx: ControlContext, principal: Principal, command: Command) {
  userOnly(principal);
  const input = inputSchemas['review.range'].parse(command.input);
  const { root, project } = projectAtRoot(ctx, principal, input.root, command.type);
  revision(ctx, command);
  return { input, root, project };
}

export function prepareRangeReview(
  ctx: ControlContext,
  principal: Principal,
  command: Command,
): Promise<Handler> {
  const { input, root, project } = rangeTarget(ctx, principal, command);
  const delivery = input.delivery_id
    ? deliveryFor(ctx, principal, input.delivery_id, project.id, root)
    : undefined;
  const contractVersion = delivery ? requireDeliveryContract(delivery) : 0;
  const dispatch = requireReviewDispatch(ctx, command, delivery, input.dispatch_id);
  const head = input.head ?? 'HEAD';
  if (delivery) {
    requireThat(
      contractVersion === (input.expected_contract_version ?? 0),
      'revision_conflict',
      'The delivery contract has changed. Refresh it before starting the review.',
    );
    requireThat(
      input.base === `refs/heads/${delivery.target_branch}` &&
        head === `refs/heads/${delivery.branch}` &&
        input.expected_range &&
        !input.paths &&
        !input.exclude_deleted &&
        !input.fallback &&
        !command.from_session_id &&
        (!input.runtimes ||
          (input.runtimes.length === 1 && input.runtimes[0] === delivery.reviewer)) &&
        (input.focus === undefined || input.focus === delivery.focus),
      'invalid_input',
      'A delivery review uses the registered branches, reviewer and focus and covers the whole diff. Confirm the current commit range.',
    );
  }
  return (async () => {
    const to_sha = await commitOf(root, head),
      target_sha = await commitOf(root, input.base);
    if (dispatch?.watch_id)
      requireThat(
        target_sha === dispatch.observed_target_sha,
        'watch_target_changed',
        'The target advanced after this watch captured its review.',
      );
    const from_sha = await mergeBase(root, target_sha, to_sha);
    if (input.expected_range)
      requireThat(
        from_sha === input.expected_range.from_sha && to_sha === input.expected_range.to_sha,
        'revision_conflict',
        'The reviewed commits have changed. Refresh the comparison before starting the review.',
      );
    requireThat(from_sha, 'invalid_input', `${input.base} and ${head} share no history`);
    requireThat(
      from_sha !== to_sha,
      'invalid_input',
      `No committed changes to review between ${input.base} and ${head}`,
    );
    const paths = input.paths ? ['--', ...input.paths.map((p) => `:(literal)${p}`)] : [];
    const filter = input.exclude_deleted ? ['--diff-filter=d'] : [];
    let ranges = [{ from_sha, to_sha }];
    const origin =
      command.from_session_id && ctx.store.get<Session>('sessions', command.from_session_id);
    if (
      origin &&
      origin.in_place?.base_sha &&
      origin.project_id === project.id &&
      ctx.store.must<Workspace>('workspaces', origin.workspace_id!).source === root
    ) {
      const owned = await sessionRangeAsync(ctx, origin);
      const requested = new Set(
        (await git(root, ['rev-list', `${from_sha}..${to_sha}`])).trim().split('\n'),
      );
      ranges = [];
      const segments: CommitRange[] = owned.segments ?? [owned];
      for (const segment of segments) {
        const line = segment.include_merged ? { from_sha, to_sha } : segment;
        const eligible = segment.include_merged
          ? new Set(
              (await git(root, ['rev-list', `${segment.from_sha}..${segment.to_sha}`]))
                .trim()
                .split('\n'),
            )
          : requested;
        let parent = line.from_sha;
        const commits = await git(root, [
          'rev-list',
          '--reverse',
          '--first-parent',
          `${parent}..${line.to_sha}`,
        ]);
        for (const sha of commits.trim().split('\n').filter(Boolean)) {
          if (eligible.has(sha)) {
            const last = ranges.at(-1);
            if (last?.to_sha === parent) last.to_sha = sha;
            else ranges.push({ from_sha: parent, to_sha: sha });
          }
          parent = sha;
        }
      }
      requireThat(
        ranges.length,
        'invalid_input',
        'No commits by this session in the requested range',
      );
    }
    const [diff, messages] = await Promise.all([
      reviewPatches(root, ranges, filter, paths),
      Promise.all(
        ranges.map((range) =>
          git(root, ['log', '--format=%B', `${range.from_sha}..${range.to_sha}`]),
        ),
      ),
    ]);
    requireThat(
      diff.length > 0,
      'invalid_input',
      input.paths || input.exclude_deleted
        ? 'No changes under the given paths, or only deletions'
        : 'No committed file changes in this range',
    );
    const goal = messages.join('\n').slice(0, 2000);
    const reviewed = { source: root, from_sha: ranges[0]!.from_sha, to_sha: ranges.at(-1)!.to_sha };
    const focus = delivery ? delivery.focus : input.focus;
    const acceptance = delivery?.contract
      ? `Delivery contract v${contractVersion}: ${delivery.title}\nAcceptance criteria:\n${delivery.contract.criteria
          .map((criterion, index) => `${index + 1}. ${criterion}`)
          .join('\n')}\n\n`
      : '';
    const prompt = `${rangeInstruction}\n\n${acceptance}Task goal:\n${goal}\n\n${focusPart(focus)}Changes:\n${diff.toString('utf8')}`;
    if (delivery)
      requireThat(
        Buffer.byteLength(prompt) <= textLimit,
        'invalid_input',
        'The complete diff exceeds the delivery review limit. Split the work into smaller branches.',
      );
    if (dispatch?.watch_id && delivery) await verifyWatchCheckout(ctx, dispatch, delivery);
    const pathSet = (named?: string[]) => [...new Set(named)].sort().join('\0');
    return (ctx: ControlContext, principal: Principal, command: Command) => {
      const { input, project } = rangeTarget(ctx, principal, command);
      const current = delivery && deliveryFor(ctx, principal, delivery.id, project.id, root);
      if (current)
        requireThat(
          requireDeliveryContract(current) === contractVersion,
          'revision_conflict',
          'The delivery contract has changed. Refresh it before starting the review.',
        );
      requireReviewDispatch(ctx, command, current, input.dispatch_id);
      const attempts = current && deliveryAttempts(ctx, current);
      if (attempts) {
        requireThat(
          !attempts.landings.some((row) => ['queued', 'running', 'landed'].includes(row.state)),
          'invalid_state',
          'This delivery is landing or has already landed.',
        );
        requireThat(
          !attempts.reviews.some((row) => row.state === 'running'),
          'resource_busy',
          'This delivery already has a review in progress.',
        );
      }
      const busy = ctx.store
        .list<Review>('reviews')
        .some(
          (review) =>
            review.state === 'running' &&
            review.project_id === project.id &&
            review.delivery_id === delivery?.id &&
            review.refs &&
            review.range?.source === root &&
            review.range.from_sha === reviewed.from_sha &&
            review.range.to_sha === reviewed.to_sha &&
            pathSet(review.refs.paths) === pathSet(input.paths),
        );
      requireThat(!busy, 'resource_busy', 'This range is already under review');
      const reviewer =
        delivery?.reviewer ?? (input.runtimes ? undefined : reviewerRuntime(ctx, project.id, ''));
      requireThat(
        input.runtimes || reviewer,
        'unsupported_capability',
        'No runtime can run a read-only review',
      );
      const trial =
        current && attempts
          ? reviewExperimentContext(
              ctx,
              current,
              attempts.reviews,
              to_sha,
              textLimit - Buffer.byteLength(prompt),
              prompt,
            )
          : undefined;
      const strategy =
        !trial && current && attempts
          ? selectReviewStrategy(
              ctx,
              current,
              attempts.reviews,
              to_sha,
              textLimit - Buffer.byteLength(prompt),
              prompt,
            )
          : undefined;
      const review = startReview(ctx, project.id, input.runtimes ?? [reviewer!], {
        round: (attempts ? attempts.reviews.length : 0) + 1,
        cause: command.command_id,
        prompt: strategy?.prompt ?? (trial ? trial.context + prompt : prompt),
        workflow_experiment: trial?.exposure,
        workflow_strategy: strategy?.use,
        artifact: diff,
        delivery_id: delivery?.id,
        delivery_contract_version: contractVersion || undefined,
        delivery_dispatch_id: input.dispatch_id,
        range: reviewed,
        refs: {
          base: input.base,
          head,
          ...(input.paths ? { paths: input.paths } : {}),
          ...(focus ? { focus } : {}),
          ...(input.exclude_deleted !== undefined
            ? { exclude_deleted: input.exclude_deleted }
            : {}),
        },
        fallback: input.fallback,
      });
      if (strategy) reserveReviewStrategy(ctx, review, strategy.row);
      markReviewDispatched(ctx, review, command.command_id);
      return { ...review, review_id: review.id };
    };
  })();
}

export const reviewHandlers: Handlers = {
  'review.finding': (ctx, principal, command) => {
    requireThat(principal.role === 'reviewer', 'permission_denied', 'Reviewer session required');
    const session = sessionPrincipal(ctx, principal);
    projectAccess(ctx, principal, session.project_id, command.type);
    revision(ctx, command);
    const finding = recordFinding(
      ctx,
      session,
      inputSchemas['review.finding'].parse(command.input),
    );
    requireThat(finding, 'invalid_state', 'Review is not accepting findings');
    return finding.status === 'rejected'
      ? { error: finding.reason ?? finding.artifact_error, finding }
      : finding;
  },
  'review.verdict': (ctx, principal, command) => {
    requireThat(principal.role === 'reviewer', 'permission_denied', 'Reviewer session required');
    const session = sessionPrincipal(ctx, principal);
    projectAccess(ctx, principal, session.project_id, command.type);
    revision(ctx, command);
    const input = inputSchemas['review.verdict'].parse(command.input);
    const review = session.review_id
      ? ctx.store.must<Review>('reviews', session.review_id)
      : undefined;
    requireThat(
      review?.state === 'running' && review.session_ids.includes(session.id),
      'invalid_state',
      'Review is not accepting verdicts',
    );
    const verdict = {
      session_id: session.id,
      runtime: session.runtime,
      ...input,
      at: ctx.store.now(),
    };
    const next = ctx.store.update<Review>(
      'reviews',
      {
        ...review,
        verdicts: [
          ...(review.verdicts ?? []).filter(
            (given) => given !== reviewerVerdict(review, session.id, session.runtime),
          ),
          verdict,
        ],
      },
      review.revision,
    );
    ctx.store.event(
      'review.verdict_recorded',
      next,
      review.project_id,
      verdict,
      command.command_id,
    );
    return verdict;
  },
  'review.finding.resolve': (ctx, principal, command) => {
    requireThat(
      principal.role === 'user',
      'permission_denied',
      'Resolving review findings requires user authority',
    );
    const input = inputSchemas['review.finding.resolve'].parse(command.input),
      review = ctx.store.must<Review>('reviews', input.review_id);
    projectAccess(ctx, principal, review.project_id, command.type);
    revision(ctx, command, review);
    const finding = review.findings.find((item) => item.id === input.finding_id);
    requireThat(finding, 'not_found', 'Review finding not found');
    requireThat(
      finding.status === 'open' || finding.status === 'stale',
      'invalid_state',
      `Review finding is ${finding.status}; only an open or stale finding can be resolved`,
    );
    const resolution: NonNullable<ReviewFinding['resolution']> = {
      outcome: input.outcome,
      ...(input.note === undefined ? {} : { note: input.note }),
      resolved_at: ctx.store.now(),
      resolved_by: principal.id,
    };
    const next = ctx.store.update<Review>(
      'reviews',
      {
        ...review,
        findings: review.findings.map((item) =>
          item.id === finding.id ? { ...item, resolution } : item,
        ),
      },
      review.revision,
    );
    ctx.store.event(
      'review.finding_resolved',
      next,
      review.project_id,
      {
        finding_id: finding.id,
        outcome: input.outcome,
        ...(finding.resolution ? { previous: finding.resolution } : {}),
      },
      command.command_id,
    );
    return next;
  },
};

export function reviewTimeReader(ctx: ControlContext, projectId: string) {
  const times = new Map<string, Pick<Review, 'started_at' | 'ended_at'>>();
  for (const event of ctx.store.kindEvents(projectId, [
    'review.requested',
    'review.completed',
    'review.failed',
  ])) {
    const time = times.get(event.aggregate_id) ?? {};
    if (event.kind === 'review.requested') time.started_at = event.created_at;
    else time.ended_at = event.created_at;
    times.set(event.aggregate_id, time);
  }
  return (review: Review) => times.get(review.id) ?? {};
}

export function reviewExecutionReader(ctx: ControlContext, projectId: string) {
  const sessions = new Map(
    ctx.store
      .list<Session>('sessions')
      .filter((session) => session.project_id === projectId)
      .map((session) => [session.id, session]),
  );
  const turns = new Map<string, SessionTurn>();
  for (const turn of ctx.store.list<SessionTurn>('session_turns'))
    if (turn.project_id === projectId && turn.kind === 'send' && !turn.rolled_back)
      turns.set(turn.session_id, turn);
  const errors = new Map<string, string>();
  const failureCodes = new Map<string, string>();
  for (const event of ctx.store.kindEvents(projectId, ['turn.failed', 'turn.cancelled'])) {
    const { error, error_code } =
      (event.payload as { error?: unknown; error_code?: unknown } | undefined) ?? {};
    if (typeof error === 'string') errors.set(event.aggregate_id, error.slice(0, 500));
    if (event.kind === 'turn.failed' && typeof error_code === 'string')
      failureCodes.set(event.aggregate_id, error_code);
  }
  const codeOf = (turn: SessionTurn) =>
    (
      ctx.store
        .statement(
          "SELECT payload ->> '$.error_code' AS code FROM events WHERE aggregate_id=? AND kind='agent.turn.completed' AND payload ->> '$.turn_id'=? ORDER BY sequence DESC LIMIT 1",
        )
        .get(turn.session_id, turn.id) as { code: string | null } | undefined
    )?.code;
  return (review: Review): NonNullable<Review['executions']> =>
    review.runtimes.map((name, index) => {
      const session = review.session_ids
        .map((id) => sessions.get(id))
        .find((session) => session?.runtime === name);
      const turn = session && turns.get(session.id);
      const error = turn && (errors.get(turn.id) ?? turn.delivery_reason);
      const code =
        turn?.state === 'failed' ? (codeOf(turn) ?? failureCodes.get(turn.id)) : undefined;
      return {
        runtime: name,
        session_id: session?.id ?? review.session_ids[index],
        state: turn?.state ?? 'unknown',
        ...(error ? { error: error.slice(0, 500) } : {}),
        ...(code ? { error_code: code } : {}),
      };
    });
}

export function projectReviewMetrics(
  ctx: ControlContext,
  principal: Principal,
  projectId: string,
): ReviewMetrics[] {
  projectAccess(ctx, principal, projectId, 'project.review.metrics');
  ctx.store.must<Project>('projects', projectId);
  const reviews = ctx.store
    .list<Review>('reviews')
    .filter((review) => review.project_id === projectId);
  const rows = new Map<string, ReviewMetrics>();
  for (const review of reviews) {
    for (const name of review.runtimes) {
      let row = rows.get(name);
      if (!row)
        rows.set(
          name,
          (row = {
            runtime: name,
            reviews: 0,
            reviews_without_findings: 0,
            findings: 0,
            fixed: 0,
            intentional: 0,
            not_worth_it: 0,
            wrong: 0,
            unresolved: 0,
            invalid: 0,
          }),
        );
      row.reviews++;
      let valid = 0;
      for (const finding of review.findings) {
        if (finding.runtime !== name) continue;
        row.findings++;
        if (finding.status === 'rejected') {
          row.invalid++;
          continue;
        }
        valid++;
        if (finding.resolution) row[finding.resolution.outcome]++;
        else if (finding.status === 'open') row.unresolved++;
      }
      if (valid === 0) row.reviews_without_findings++;
    }
  }
  return [...rows.values()].sort((a, b) => a.runtime.localeCompare(b.runtime));
}

function boundedInput(input: string): string {
  const bytes = Buffer.from(input);
  if (bytes.length <= textLimit) return input;
  let end = textLimit;
  for (;;) {
    const suffix = `\n[${bytes.length - end} bytes omitted]\n`;
    let next = Math.min(end, textLimit - Buffer.byteLength(suffix));
    while (next > 0 && (bytes[next]! & 0xc0) === 0x80) next--;
    if (next === end) return bytes.subarray(0, end).toString('utf8') + suffix;
    end = next;
  }
}

export function reviewerDirectory(
  ctx: ControlContext,
  projectId: string,
  reviewId: string,
  sessionId: string,
): string {
  if (!ctx.workspaceRoot)
    return path.resolve(path.dirname(ctx.files.directory), 'reviews', reviewId, sessionId);
  const folder =
    projectFolders(ctx, projectId).find((candidate) =>
      existsSync(path.join(candidate, 'reviews', reviewId)),
    ) ?? projectFolder(ctx, projectId);
  return resolvedPath(path.join(folder, 'reviews', reviewId, sessionId));
}

export function reviewerRuntime(
  ctx: ControlContext,
  projectId: string,
  writerRuntime: string,
): string | undefined {
  const defaults = sessionDefaults(ctx, ctx.store.must<Project>('projects', projectId));
  const preferred = defaults?.reviewer ?? (defaults?.single_model ? defaults : undefined);
  if (preferred && admittedReviewer(ctx, preferred.runtime)) return preferred.runtime;
  const fallback = defaults?.fallbacks?.reviewer;
  if (preferred && fallback && admittedReviewer(ctx, fallback.runtime)) return fallback.runtime;
  return (
    [...ctx.adapters.keys()].find(
      (name) => name !== writerRuntime && admittedReviewer(ctx, name),
    ) ?? (admittedReviewer(ctx, writerRuntime) ? writerRuntime : undefined)
  );
}

function reviewerVerdict(
  review: Review,
  sessionId: string,
  runtime: string | undefined,
): NonNullable<Review['verdicts']>[number] | undefined {
  return review.verdicts?.find((verdict) =>
    verdict.session_id === undefined
      ? verdict.runtime === runtime
      : verdict.session_id === sessionId,
  );
}

function startReview(
  ctx: ControlContext,
  projectId: string,
  names: string[],
  options: {
    round: number;
    cause: string;
    prompt: string;
    artifact: Buffer;
    session_id?: string;
    delivery_id?: string;
    delivery_contract_version?: number;
    delivery_dispatch_id?: string;
    workflow_experiment?: Review['workflow_experiment'];
    workflow_strategy?: Review['workflow_strategy'];
    notify_session_id?: string;
    range?: NonNullable<Review['range']>;
    refs?: Review['refs'];
    fallback?: string[];
    choice?: { model?: string; effort?: EffortLevel };
  },
): Review {
  const project = ctx.store.must<Project>('projects', projectId),
    runtimes = [...new Set(names)],
    cause = options.cause,
    review: Review = {
      id: id(),
      revision: 1,
      project_id: project.id,
      ...(options.session_id ? { session_id: options.session_id } : {}),
      ...(options.delivery_id
        ? { delivery_id: options.delivery_id, started_at: ctx.store.now() }
        : {}),
      ...(options.delivery_contract_version && {
        delivery_contract_version: options.delivery_contract_version,
      }),
      ...(options.delivery_dispatch_id && { delivery_dispatch_id: options.delivery_dispatch_id }),
      ...(options.workflow_experiment && { workflow_experiment: options.workflow_experiment }),
      ...(options.workflow_strategy && { workflow_strategy: options.workflow_strategy }),
      ...(options.range ? { range: options.range } : {}),
      ...(options.refs ? { refs: options.refs } : {}),
      ...(options.notify_session_id ? { notify_session_id: options.notify_session_id } : {}),
      ...(options.fallback ? { fallback: options.fallback } : {}),
      round: options.round,
      runtimes,
      state: 'running',
      findings: [],
      session_ids: [],
    };
  for (const name of [...runtimes, ...(options.fallback ?? [])]) runtime(ctx, name, 'reviewer');
  const prompt = boundedInput(options.prompt);
  review.input_hash = ctx.files.put(Buffer.from(prompt)).hash;
  const directories: string[] = [];
  for (const name of runtimes) {
    const reviewer = openReviewer(ctx, project, review.id, name, prompt, cause, options.choice);
    directories.push(reviewer.directory);
    review.session_ids.push(reviewer.id);
  }
  for (const directory of directories) writeArtifact(directory, options.artifact);
  insert(ctx, 'reviews', review, 'review.requested', project.id, cause);
  return review;
}

function openReviewer(
  ctx: ControlContext,
  project: Project,
  reviewId: string,
  name: string,
  prompt: string,
  cause: string,
  choice?: { model?: string; effort?: EffortLevel },
): { id: string; directory: string } {
  const { model, effort } = reviewerSettings(ctx, project, name, choice);
  const reviewer: Session = {
    id: id(),
    revision: 1,
    project_id: project.id,
    runtime: name,
    ...(model !== undefined ? { requested_model: model } : {}),
    ...(effort !== undefined ? { requested_effort: effort } : {}),
    review_id: reviewId,
    state: 'running',
    turn_count: 1,
  };
  const directory = reviewerDirectory(ctx, project.id, reviewId, reviewer.id);
  if (ctx.workspaceRoot) {
    assertManagedLocation(directory);
    requireThat(
      inside(ctx.workspaceRoot, directory),
      'scope_violation',
      'Reviewer path outside managed workspace root',
    );
  }
  insert(ctx, 'sessions', reviewer, 'session.opened', project.id, cause);
  const turn: SessionTurn = {
    id: id(),
    revision: 1,
    project_id: project.id,
    session_id: reviewer.id,
    model: reviewer.reported_model ?? reviewer.requested_model ?? null,
    input: prompt,
    kind: 'send',
    delivery: 'pending',
    state: 'queued',
  };
  insert(ctx, 'session_turns', turn, 'turn.queued', project.id, cause);
  ctx.store.enqueue('session.turn', { turn_id: turn.id });
  return { id: reviewer.id, directory };
}

function writeArtifact(directory: string, artifact: Buffer) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(directory, ARTIFACT), artifact, { flag: 'wx', mode: 0o600 });
}

const reviewing = (review: Review) =>
  review.session_ids.filter(
    (sessionId) => !review.replacements?.some((replaced) => replaced.session_id === sessionId),
  );

function replaceLimitedReviewers(
  ctx: ControlContext,
  review: Review,
  turns: SessionTurn[],
): boolean {
  if (!review.fallback) return false;
  const project = ctx.store.must<Project>('projects', review.project_id),
    writer = review.session_id
      ? ctx.store.get<Session>('sessions', review.session_id)?.runtime
      : undefined;
  let next = review;
  for (const sessionId of reviewing(review)) {
    const turn = turns.find((t) => t.session_id === sessionId);
    if (turn?.state !== 'failed') continue;
    const ended = ctx.store
      .statement(
        "SELECT payload ->> '$.error_code' AS code FROM events WHERE aggregate_id=? AND kind='agent.turn.completed' AND payload ->> '$.turn_id'=? ORDER BY sequence DESC LIMIT 1",
      )
      .get(sessionId, turn.id) as { code: string | null } | undefined;
    if (ended?.code !== 'usage_limit') continue;
    const by = review.fallback.find((name) => name !== writer && !next.runtimes.includes(name));
    if (!by) break;
    const opened = openReviewer(ctx, project, review.id, by, turn.input, turn.id);
    writeArtifact(
      opened.directory,
      readFileSync(path.join(reviewerDirectory(ctx, project.id, review.id, sessionId), ARTIFACT)),
    );
    const replacement = {
      runtime: ctx.store.must<Session>('sessions', sessionId).runtime,
      session_id: sessionId,
      by,
      reason: 'usage_limit' as const,
    };
    next = ctx.store.update<Review>(
      'reviews',
      {
        ...next,
        runtimes: [...next.runtimes, by],
        session_ids: [...next.session_ids, opened.id],
        replacements: [...(next.replacements ?? []), replacement],
      },
      next.revision,
    );
    ctx.store.event('review.reviewer_replaced', next, project.id, replacement, turn.id);
  }
  return next !== review;
}

export function recordFinding(
  ctx: ControlContext,
  session: Session,
  input: ReturnType<(typeof inputSchemas)['review.finding']['parse']> | undefined,
): ReviewFinding | undefined {
  if (!session.review_id) return;
  const review = ctx.store.must<Review>('reviews', session.review_id);
  if (review.state !== 'running' || !review.session_ids.includes(session.id)) return;
  const finding: ReviewFinding = {
    id: id(),
    review_id: review.id,
    runtime: session.runtime,
    round: review.round,
    ...(input ?? { location: '', quote: '', evidence: '', impact: '', blocking: false }),
    status: 'open',
  };
  if (!input) {
    finding.status = 'rejected';
    finding.reason = 'incomplete_finding';
  } else {
    try {
      let inputBytes: Buffer | undefined;
      if (review.input_hash !== undefined) {
        requireThat(
          /^[a-f0-9]{64}$/.test(review.input_hash),
          'hash_mismatch',
          'Invalid review input hash',
        );
        inputBytes = readBoundedSync(path.join(ctx.files.directory, review.input_hash), textLimit);
        requireThat(
          createHash('sha256').update(inputBytes).digest('hex') === review.input_hash,
          'hash_mismatch',
          'Stored review input bytes changed',
        );
      }
      if (!inputBytes?.includes(Buffer.from(finding.quote))) {
        finding.status = 'rejected';
        finding.reason = 'quote_not_in_artifact';
      } else
        finding.location = quotedLocation(
          inputBytes.toString('utf8'),
          finding.location,
          finding.quote,
        );
    } catch {
      finding.status = 'rejected';
      finding.artifact_error = 'artifact_unavailable';
    }
  }
  if (review.refs && !FINDING_PLACE.test(finding.location)) {
    finding.blocking = false;
    finding.unlocated = true;
  }
  const next = ctx.store.update(
    'reviews',
    { ...review, findings: [...review.findings, finding] },
    review.revision,
  );
  ctx.store.event('review.finding_recorded', next, review.project_id, finding);
  const reviewed =
    finding.status === 'open' && review.session_id
      ? ctx.store.get<Session>('sessions', review.session_id)
      : undefined;
  if (reviewed) markStaleFindings(ctx, reviewed);
  return ctx.store
    .must<Review>('reviews', review.id)
    .findings.find((item) => item.id === finding.id);
}

function quotedLocation(diff: string, location: string, quote: string): string {
  const place = FINDING_PLACE.exec(location),
    first = quote.split('\n')[0]!;
  if (!place || !first.trim()) return location;
  const [, file, start, end] = place,
    stated = Number(start);
  let current: string | undefined,
    line = 0,
    oldLeft = 0,
    newLeft = 0,
    found: number | undefined;
  for (const text of diff.split('\n')) {
    const mark = text[0];
    if (oldLeft > 0 || newLeft > 0) {
      if (mark === '+' || mark === ' ') {
        if (current === file && text.includes(first)) {
          if (found === undefined || Math.abs(line - stated) < Math.abs(found - stated))
            found = line;
        }
        line++;
        newLeft--;
        if (mark === ' ') oldLeft--;
        continue;
      }
      if (mark === '-') {
        oldLeft--;
        continue;
      }
      if (mark === '\\') continue;
      oldLeft = newLeft = 0;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1);
      line = Number(hunk[2]);
      newLeft = Number(hunk[3] ?? 1);
    } else if (text.startsWith('diff --git ')) current = undefined;
    else if (text.startsWith('+++ b/')) current = text.slice('+++ b/'.length);
  }
  if (found === undefined) return location;
  return `${file}:${found}${end === undefined ? '' : `-${Number(end) + found - stated}`}`;
}

const openFinding = (finding: ReviewFinding) => finding.status === 'open' && !finding.resolution;

const reviewsWithOpenFindings = (ctx: ControlContext, sessionId: string) =>
  ctx.store
    .list<Review>('reviews')
    .filter(
      (review) =>
        review.session_id === sessionId && review.range && review.findings.some(openFinding),
    );

export function markStaleFindings(ctx: ControlContext, session: Session): void {
  if (session.review_id || !reviewsWithOpenFindings(ctx, session.id).length) return;
  const work: Promise<void> = staleFindings(ctx, session).finally(() =>
    ctx.completions.delete(work),
  );
  ctx.completions.add(work);
}

function findingFiles(reviews: Review[]): string[] | undefined {
  const files = new Set<string>();
  for (const finding of reviews.flatMap((review) => review.findings.filter(openFinding))) {
    const place = FINDING_PLACE.exec(finding.location);
    if (!place) return undefined;
    files.add(place[1]!);
  }
  return [...files];
}

async function staleFindings(ctx: ControlContext, session: Session): Promise<void> {
  let range: DiffRange, source: string;
  try {
    range = await sessionRangeAsync(ctx, session);
    source = checkedPath(
      ctx,
      ctx.store.must<Project>('projects', session.project_id),
      range.source,
    );
  } catch (error) {
    if (error instanceof DomainError) return;
    throw error;
  }
  const moved = reviewsWithOpenFindings(ctx, session.id).filter(
    (review) => review.range!.to_sha !== range.to_sha,
  );
  if (!moved.length) return;
  const checked = new Set(
    moved.flatMap((review) => review.findings.filter(openFinding).map((finding) => finding.id)),
  );
  const files = findingFiles(moved);
  const patches: Buffer[] = [];
  for (const segment of range.segments ?? [range]) {
    const diff = await runGit(
      source,
      [
        '--literal-pathspecs',
        'diff',
        '--no-color',
        segment.from_sha,
        segment.to_sha,
        ...(files ? ['--', ...files] : []),
      ],
      undefined,
      true,
    );
    if (diff.exit_code !== 0 || ctx.closing) return;
    patches.push(diff.stdout);
  }
  ctx.store.transaction(() => {
    for (const { id: reviewId } of moved) {
      const review = ctx.store.must<Review>('reviews', reviewId);
      const stale = review.findings.filter(
        (finding) =>
          checked.has(finding.id) &&
          openFinding(finding) &&
          !patches.some((patch) => patch.includes(Buffer.from(finding.quote))),
      );
      if (!stale.length) continue;
      const next = ctx.store.update<Review>(
        'reviews',
        {
          ...review,
          findings: review.findings.map((finding) =>
            stale.includes(finding) ? { ...finding, status: 'stale' as const } : finding,
          ),
        },
        review.revision,
      );
      for (const finding of stale)
        ctx.store.event('review.finding_marked_stale', next, review.project_id, {
          finding_id: finding.id,
          to_sha: range.to_sha,
        });
    }
  });
  ctx.changed();
}

export function settleReview(
  ctx: ControlContext,
  reviewId: string,
  recovering = false,
  reconciled: ReadonlyMap<string, WrittenState> = new Map(),
): void {
  const review = ctx.store.must<Review>('reviews', reviewId);
  if (recovering) {
    for (const sessionId of review.session_ids) {
      const session = ctx.store.get<Session>('sessions', sessionId);
      if (!session || session.state !== 'reconciling') continue;
      try {
        confirmTermination(ctx, session);
      } catch (error) {
        if (error instanceof DomainError && error.code === 'termination_unconfirmed') continue;
        throw error;
      }
      closeReconciledSession(ctx, session, reconciled.get(session.id));
    }
  }
  if (review.state !== 'running') return;
  const turns = ctx.store.list<SessionTurn>('session_turns');
  if (!recovering && replaceLimitedReviewers(ctx, review, turns)) return;
  const states = reviewing(review).map((sessionId) => {
    const session = ctx.store.get<Session>('sessions', sessionId);
    const turn = turns.find((t) => t.session_id === sessionId);
    return session && turn ? turn.state : 'failed';
  });
  const state = recovering
    ? states.every((s) => s === 'completed')
      ? 'completed'
      : 'failed'
    : states.some((s) => s === 'queued' || s === 'running')
      ? 'running'
      : states.some((s) => s === 'completed')
        ? 'completed'
        : 'failed';
  if (state === 'running') return;
  const incomplete = state === 'completed' ? incompleteReason(ctx, review, turns) : undefined;
  const next = ctx.store.update<Review>(
    'reviews',
    {
      ...review,
      state,
      ...(review.delivery_id ? { ended_at: ctx.store.now() } : {}),
      ...(incomplete ? { incomplete } : {}),
    },
    review.revision,
  );
  ctx.store.event(
    `review.${state}`,
    next,
    review.project_id,
    recovering ? { reason: 'daemon_restart' } : {},
  );
  ctx.store.enqueue('review.remove', { review_id: review.id });
  notifyRequestingSession(ctx, next, turns);
}

function incompleteReason(
  ctx: ControlContext,
  review: Review,
  turns: SessionTurn[],
): string | undefined {
  const reasons = reviewing(review).flatMap((sessionId) => {
    const name = ctx.store.get<Session>('sessions', sessionId)?.runtime ?? sessionId,
      turn = turns.find((t) => t.session_id === sessionId),
      findings = review.findings.filter((finding) => finding.runtime === name);
    if (turn?.state !== 'completed') return [`reviewer ${name} ${turn?.state ?? 'failed'}`];
    if (findings.some((finding) => finding.artifact_error))
      return [`reviewer ${name} could not read the review input`];
    if (
      !reviewerVerdict(review, sessionId, name) &&
      !findings.some((finding) => finding.status !== 'rejected') &&
      !finalOutput(ctx, sessionId, turn.id)
    )
      return [`reviewer ${name} ended its turn with no finding and no reply`];
    return [];
  });
  return reasons.length ? reasons.join('; ') : undefined;
}

function reviewResults(ctx: ControlContext, review: Review, turns: SessionTurn[]): string[] {
  const executions = reviewExecutionReader(ctx, review.project_id)(review);
  return [
    ...review.session_ids.map((sessionId) => {
      const session = ctx.store.get<Session>('sessions', sessionId);
      const turn = turns.find((turn) => turn.session_id === sessionId);
      const runtime = session?.runtime ?? sessionId,
        state = turn?.state ?? 'failed',
        given = reviewerVerdict(review, sessionId, runtime);
      const execution = executions.find((each) => each.session_id === sessionId);
      const detail =
        state === 'failed'
          ? [execution?.error_code, execution?.error?.split(/\r?\n/, 1)[0]]
              .filter(Boolean)
              .join(': ')
          : '';
      const line = `Reviewer ${runtime}: ${state}${detail ? ` (${detail})` : ''}.${given ? ` Verdict ${given.verdict}: ${given.summary}` : state === 'completed' ? ' No verdict given.' : ''}`;
      return state === 'failed' && line.length > 300 ? `${line.slice(0, 299)}…` : line;
    }),
    ...(review.incomplete ? [`Incomplete: ${review.incomplete}.`] : []),
    'Only findings whose quotes match the supplied artifact follow. Failed or cancelled reviewers are not a clean review.',
    ...review.findings
      .filter((finding) => finding.status === 'open' || blockingUnresolved(finding))
      .map(
        (finding) =>
          `${finding.runtime} ${finding.location} (${finding.blocking ? 'must fix before merge' : 'report-only'}${finding.status === 'stale' ? ', stale' : ''})\nQuote: ${finding.quote}\nEvidence: ${finding.evidence}\nImpact: ${finding.impact}${finding.reproduction === undefined ? '' : `\nReproduction: ${JSON.stringify(finding.reproduction)}`}`,
      ),
  ];
}

function notifyRequestingSession(ctx: ControlContext, review: Review, turns: SessionTurn[]): void {
  if (!review.notify_session_id) return;
  const blocking = review.findings.some(blockingUnresolved);
  const conductor = ctx.store.get<Session>('sessions', review.notify_session_id)?.conductor;
  const refusal =
    review.session_id && verdictRefusal(ctx, reviewsSinceLanding(ctx, review.session_id));
  const lines = [
    `${conductor ? '[review] ' : ''}[Pantheon] Review ${review.id}: ${review.state}. Reviewed session ${review.session_id}.`,
    ...(review.range
      ? [`Reviewed commits: ${review.range.from_sha}..${review.range.to_sha}.`]
      : []),
    ...reviewResults(ctx, review, turns),
    ...(blocking
      ? ['report_ready is refused until a later review has no open blocking findings.']
      : []),
    ...(failedReview(review) ? [failedReviewNotice(review.round)] : []),
    ...(refusal ? [refusal] : []),
  ];
  notifySession(ctx, review.notify_session_id, lines.join('\n'), review.id);
}
