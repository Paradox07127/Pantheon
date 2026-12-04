import {
  DomainError,
  id,
  requireThat,
  type Delivery,
  type Landing,
  type LandingItem,
  type Principal,
  type Project,
  type Workspace,
} from '@pantheon/domain';
import { inputSchemas, type Command } from '@pantheon/protocol';
import {
  projectAccess,
  revision,
  userOnly,
  type ControlContext,
  type Handler,
  type Handlers,
  type Preparers,
} from './context.js';
import { deliveryAttempts, deliveryFor, deliveryReviewFor } from './delivery.js';
import { botRefusal, callerBot, takeOverDelivery, userOrBot } from './bots.js';
import { requireDeliveryContract } from './delivery-contract.js';
import { passingReviewers } from './review-verdict.js';
import { gitFailure, runGit } from './git.js';
import {
  afterSourceLandings,
  landWorkspace,
  projectGateCommands,
  recordGateBaseline,
  type GateCommands,
  type LandingOwner,
} from './landing.js';
import {
  gateRunPassed,
  insertLandingRecord,
  listLandedCommits,
  recordEndSequence,
} from './project-landings.js';
import { recordGateSignals } from './signals.js';
import { commitOf, isAncestor, mergeBase } from './merge-preview.js';
import { projectAtRoot } from './review.js';
import { userGit } from './source-git.js';
import { registerWorkspace } from './workspace.js';

function landTarget(ctx: ControlContext, principal: Principal, command: Command) {
  const input = inputSchemas['project.land'].parse(command.input);
  if (callerBot(ctx, principal))
    requireThat(
      input.delivery_id && !input.allow_gate_change,
      'permission_denied',
      'A bot lands only its delivery, and only the user allows a gate change',
    );
  else userOnly(principal);
  const { root, project } = projectAtRoot(ctx, principal, input.root, command.type);
  revision(ctx, command);
  if (!projectGateCommands(project, root)?.length)
    throw new DomainError(
      'no_gate_commands',
      `${root} has no gate commands; a branch lands only through the gate of its root`,
      { project_id: project.id },
    );
  return { input, root, project };
}

function landDelivery(
  ctx: ControlContext,
  principal: Principal,
  deliveryId: string,
  projectId: string,
  root: string,
) {
  const delivery = deliveryFor(ctx, principal, deliveryId, projectId, root);
  userOrBot(ctx, principal, projectId, 'land', delivery);
  return delivery;
}

async function prepareBranchLanding(
  ctx: ControlContext,
  principal: Principal,
  command: Command,
): Promise<Handler> {
  const { input, root, project } = landTarget(ctx, principal, command);
  const delivery = input.delivery_id
    ? landDelivery(ctx, principal, input.delivery_id, project.id, root)
    : undefined;
  const contractVersion = delivery ? requireDeliveryContract(delivery) : 0;
  if (delivery)
    requireThat(
      contractVersion === (input.expected_contract_version ?? 0),
      'revision_conflict',
      'The delivery contract has changed. Refresh it before landing.',
    );
  if (delivery)
    requireThat(
      input.branch === delivery.branch || input.branch === `refs/heads/${delivery.branch}`,
      'invalid_input',
      'The source branch must match the delivery.',
    );
  const checkedOut = await runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD'], undefined, true);
  requireThat(
    checkedOut.exit_code === 0,
    'invalid_state',
    `${root} has a detached HEAD; check out the branch to land onto`,
  );
  const target_branch = checkedOut.stdout.toString().trim();
  const tip = await commitOf(root, delivery ? `refs/heads/${delivery.branch}` : input.branch);
  const target = await commitOf(root, delivery ? `refs/heads/${target_branch}` : 'HEAD');
  const base = await mergeBase(root, target, tip);
  requireThat(base, 'invalid_input', `${input.branch} and ${target_branch} share no history`);
  if (delivery) {
    requireThat(
      target_branch === delivery.target_branch,
      'invalid_state',
      `Check out ${delivery.target_branch} in the project folder before landing.`,
    );
    requireThat(
      input.expected_head === tip && input.expected_target === target,
      'revision_conflict',
      'The source or target commit changed. Refresh the delivery before landing.',
    );
    requireThat(tip !== base, 'invalid_state', 'The target already contains the source branch.');
  }
  return (ctx: ControlContext, principal: Principal, command: Command) => {
    const { input, root, project } = landTarget(ctx, principal, command);
    const bot = callerBot(ctx, principal);
    const reviewId = (() => {
      if (!delivery) return;
      const current = landDelivery(ctx, principal, delivery.id, project.id, root);
      requireThat(
        requireDeliveryContract(current) === contractVersion,
        'revision_conflict',
        'The delivery contract has changed. Refresh it before landing.',
      );
      const { reviews, landings } = deliveryAttempts(ctx, current);
      requireThat(
        !landings.some((row) => ['landed', 'queued', 'running'].includes(row.state)),
        'invalid_state',
        'This delivery is landing or has already landed.',
      );
      requireThat(
        !reviews.some((row) => row.state === 'running'),
        'resource_busy',
        'A delivery review is in progress.',
      );
      const reviewed = deliveryReviewFor(current, reviews, base, tip);
      requireThat(
        reviewed && passingReviewers(reviewed).includes(delivery.reviewer),
        'invalid_state',
        'The current source and review base need a passing verdict from the delivery reviewer.',
      );
      return reviewed.id;
    })();
    requireThat(
      !ctx.store
        .list<Landing>('landings')
        .some(
          (row) =>
            row.root === root &&
            (delivery
              ? row.branch.replace(/^refs\/heads\//, '') === delivery.branch
              : row.branch === input.branch) &&
            (row.state === 'queued' || row.state === 'running'),
        ),
      'resource_busy',
      `${input.branch} is already landing`,
    );
    const landingId = id();
    const registered = registerWorkspace(
      ctx,
      {
        project_id: project.id,
        kind: 'linked_worktree',
        source: root,
        base_ref: tip,
        name: 'land',
      },
      landingId,
      true,
    );
    const workspace = ctx.store.update<Workspace>(
      'workspaces',
      { ...registered, base_sha: base, source_branch: target_branch },
      registered.revision,
    );
    const row = ctx.store.insert<Landing>('landings', {
      id: landingId,
      revision: 1,
      project_id: project.id,
      root,
      branch: delivery?.branch ?? input.branch,
      target_branch,
      workspace_id: workspace.id,
      ...(delivery
        ? {
            delivery_id: delivery.id,
            delivery_review_id: reviewId,
            ...(contractVersion && { delivery_contract_version: contractVersion }),
            source_head_sha: tip,
            delivery_target_sha: target,
            queued_at: ctx.store.now(),
          }
        : {}),
      ...(input.message === undefined ? {} : { message: input.message, squashed_sha: tip }),
      ...(input.allow_gate_change ? { allow_gate_change: true } : {}),
      ...(bot && { bot_id: bot.id }),
      state: 'queued',
    });
    ctx.store.enqueue('landing.run', { landing_id: row.id });
    if (delivery) takeOverDelivery(ctx, principal, delivery.id, command.command_id);
    return row;
  };
}

export const branchLandingPreparers: Preparers = { 'project.land': prepareBranchLanding };

export const branchLandingHandlers: Handlers = {
  'project.landing.cancel': (ctx, p, c) => {
    userOnly(p);
    const input = inputSchemas['project.landing.cancel'].parse(c.input);
    const row = ctx.store.get<Landing>('landings', input.landing_id);
    if (!row) throw new DomainError('not_found', `No landing ${input.landing_id}`);
    projectAccess(ctx, p, row.project_id, c.type);
    revision(ctx, c);
    requireThat(
      row.state === 'queued' || row.state === 'running',
      'invalid_state',
      `Landing ${row.id} already finished`,
    );
    requireThat(!row.landing, 'invalid_state', `Landing ${row.id} passed its gate and is landing`);
    return ctx.store.update<Landing>('landings', { ...row, cancel_requested: true }, row.revision);
  },
};

function gateHistory(row: Landing) {
  return {
    gate_runs: row.gate_runs ?? 0,
    first_gate_passed: row.first_gate_passed ?? false,
  };
}

type LandingOutcome = Partial<Landing> & { state: 'landed' | 'no_changes' | 'blocked' };
type FinishLanding = (
  fields: LandingOutcome,
  commands?: GateCommands,
  landedCommits?: string[],
) => void;

function finish(
  ctx: ControlContext,
  landingId: string,
  jobId: string,
  commits: string[] | null,
  fields: LandingOutcome,
  commands?: GateCommands,
  landedCommits?: string[],
): void {
  ctx.store.transaction(() => {
    const row = ctx.store.must<Landing>('landings', landingId);
    const next = ctx.store.update<Landing>(
      'landings',
      { ...row, ...fields, landing: undefined, finished_at: ctx.store.now() },
      row.revision,
    );
    const workspace = ctx.store.get<Workspace>('workspaces', row.workspace_id);
    const branch = row.branch.replace(/^refs\/heads\//, '');
    const reviews = ctx.store
      .statement(
        `
      WITH previous AS (
        SELECT ${recordEndSequence} AS cutoff
        FROM landing_records r JOIN landings l ON l.id=r.id
        WHERE r.data->>'$.project_id'=$project AND l.data->>'$.root'=$root
          AND r.data->>'$.branch' IN ($branch,$ref)
        ORDER BY r.rowid DESC LIMIT 1
      )
      SELECT count(*) AS rounds FROM reviews
      WHERE json_extract(data,'$.project_id')=$project AND data->>'$.range.source'=$root
        AND (NOT EXISTS (SELECT 1 FROM previous) OR EXISTS (
          SELECT 1 FROM events WHERE aggregate_id=reviews.id AND kind='review.requested'
            AND sequence>(SELECT cutoff FROM previous)
        ))
        AND data->>'$.range.to_sha' IN (SELECT value FROM json_each($commits))
    `,
      )
      .get({
        $project: row.project_id,
        $root: row.root,
        $branch: branch,
        $ref: `refs/heads/${branch}`,
        $commits: JSON.stringify(commits),
      });
    insertLandingRecord(
      ctx,
      {
        id: row.id,
        revision: 1,
        project_id: row.project_id,
        branch: row.branch,
        state: fields.state,
        reason: next.reason ?? null,
        ended_at: next.finished_at!,
        landed_sha: fields.state === 'landed' ? next.to_sha! : null,
        ...gateHistory(next),
        review_rounds: commits === null ? null : Number(reviews!.rounds),
        turns: 0,
        input_tokens: 0,
        output_tokens: 0,
        wall_ms: null,
      },
      landedCommits,
    );
    if (next.state === 'landed')
      recordGateBaseline(
        ctx,
        next,
        next.project_id,
        next.root,
        next.target_branch,
        next.gate_results,
        commands,
      );
    ctx.store.mark(jobId, 'done');
    if (workspace && workspace.removed_at === undefined)
      ctx.store.enqueue('workspace.remove', { workspace_id: row.workspace_id, reason: 'landing' });
  });
}

function updateRow(
  ctx: ControlContext,
  landingId: string,
  fields: (row: Landing) => Partial<Landing>,
): void {
  ctx.store.transaction(() => {
    const row = ctx.store.must<Landing>('landings', landingId);
    ctx.store.update<Landing>('landings', { ...row, ...fields(row) }, row.revision);
  });
}

async function squash(
  workspace: Workspace,
  base: string,
  message: string,
): Promise<string | undefined> {
  const read = async (args: string[]) => {
    const result = await runGit(workspace.path, args, undefined, true);
    requireThat(result.exit_code === 0, 'git_failed', gitFailure(result, false));
    return result.stdout.toString().trim();
  };
  const head = await read(['rev-parse', '--verify', 'HEAD^{commit}']);
  if (head === base) return;
  if (
    (await read(['rev-list', '--count', `${base}..HEAD`])) === '1' &&
    (await read(['log', '-1', '--format=%B', 'HEAD'])) === message.trim()
  )
    return;
  await read(['reset', '--quiet', '--soft', base]);
  const staged = await runGit(workspace.path, ['diff', '--cached', '--quiet'], undefined, true);
  if (staged.exit_code === 0) return;
  const committed = await userGit(workspace.path, ['commit', '--quiet', '-m', message]);
  if (committed.ok) return;
  await read(['reset', '--quiet', '--soft', head]);
  return (committed.output || 'git commit failed').split('\n')[0];
}

async function squashedAncestor(
  ctx: ControlContext,
  row: Landing,
  worktree: string,
): Promise<string | undefined> {
  const target = `refs/heads/${row.target_branch}`;
  const cuts: string[] = [];
  for (const other of ctx.store.list<Landing>('landings'))
    if (
      other.state === 'landed' &&
      other.squashed_sha !== undefined &&
      other.to_sha !== undefined &&
      other.root === row.root &&
      other.target_branch === row.target_branch
    ) {
      const cut = await runGit(
        worktree,
        ['merge-base', 'HEAD', other.squashed_sha],
        undefined,
        true,
      );
      const sha = cut.stdout.toString().trim();
      const kept = await runGit(
        row.root,
        ['cat-file', '-e', `${other.to_sha}^{commit}`],
        undefined,
        true,
      );
      if (
        cut.exit_code === 0 &&
        kept.exit_code === 0 &&
        !(await isAncestor(row.root, sha, target)) &&
        (await isAncestor(row.root, other.to_sha, target))
      )
        cuts.push(sha);
    }
  for (const cut of cuts) {
    let nearest = true;
    for (const other of cuts) nearest &&= await isAncestor(worktree, other, cut);
    if (nearest) return cut;
  }
}

async function landBranch(
  ctx: ControlContext,
  landingId: string,
  finish: FinishLanding,
  collectCommits: (base: string) => Promise<void>,
): Promise<void> {
  const workspaceId = ctx.store.must<Landing>('landings', landingId).workspace_id;
  let workspace = ctx.store.must<Workspace>('workspaces', workspaceId);
  const cancelled = () => ctx.store.must<Landing>('landings', landingId).cancel_requested === true;
  const block = (reason: string) => finish({ state: 'blocked', reason });
  while (['queued', 'running'].includes(workspace.provisioning!.state)) {
    if (cancelled()) return block('cancelled');
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (ctx.closing) return;
    workspace = ctx.store.must<Workspace>('workspaces', workspaceId);
  }
  if (cancelled()) return block('cancelled');
  if (workspace.provisioning!.state !== 'ready') return block('workspace_failed');
  if (ctx.store.must<Landing>('landings', landingId).state === 'queued')
    updateRow(ctx, landingId, () => ({ state: 'running', started_at: ctx.store.now() }));
  let entered = false,
    ended = false;
  const landed = afterSourceLandings(
    ctx,
    ctx.store.must<Landing>('landings', landingId).root,
    async () => {
      entered = true;
      if (ended || ctx.closing) return;
      const row = ctx.store.must<Landing>('landings', landingId);
      const squashedTip = await squashedAncestor(ctx, row, workspace.path);
      await collectCommits(
        squashedTip ?? row.landing?.from_sha ?? `refs/heads/${row.target_branch}`,
      );
      if (cancelled()) return block('cancelled');
      const refusal = () =>
        row.bot_id &&
        botRefusal(
          ctx,
          row.project_id,
          row.bot_id,
          'land',
          row.delivery_id ? [ctx.store.must<Delivery>('deliveries', row.delivery_id)] : [],
        );
      const refused = refusal();
      if (refused) return block(refused);
      const project = ctx.store.must<Project>('projects', row.project_id);
      const commands = projectGateCommands(project, row.root);
      if (!commands?.length) return block('no_gate_commands');
      if (row.message !== undefined) {
        const worktree = ctx.store.must<Workspace>('workspaces', workspaceId);
        const failed = await squash(worktree, squashedTip ?? worktree.base_sha!, row.message);
        if (failed !== undefined)
          return finish({
            state: 'blocked',
            reason: `commit_failed: ${failed}`,
          });
      }
      workspace = ctx.store.must<Workspace>('workspaces', workspaceId);
      const head = await runGit(
        workspace.path,
        ['rev-parse', '--verify', 'HEAD^{commit}'],
        undefined,
        true,
      );
      const owner: LandingOwner = {
        key: `land-${landingId}`,
        projectId: row.project_id,
        cancelled,
        beforeLand: () => {
          const refused = refusal();
          if (refused) block(refused);
          return !refused;
        },
        allowGateChange: row.allow_gate_change,
        byBot: row.bot_id !== undefined,
        squashedTip,
        ...(row.delivery_id && row.delivery_target_sha && row.source_head_sha
          ? {
              expectedTarget: row.delivery_target_sha,
              expectedSource: {
                ref: `refs/heads/${row.branch}`,
                sha: row.source_head_sha,
              },
            }
          : {}),
        event: (kind, payload) =>
          updateRow(ctx, landingId, (current) => {
            if (kind === 'gate_started') {
              const { gate_runs, first_gate_passed } = gateHistory(current);
              return {
                gate_runs: gate_runs + 1,
                first_gate_passed,
                gate_results: [],
                gate_started_at: ctx.store.now(),
                gate_finished_at: undefined,
              };
            }
            const results = payload.results as NonNullable<LandingItem['gate_results']>;
            if (kind === 'gate_step_checked') return { gate_results: results };
            const branch = row.branch.replace(/^refs\/heads\//, '');
            recordGateSignals(
              ctx,
              row.project_id,
              `branch:${JSON.stringify([row.root, branch])}`,
              payload.commit as string,
              results,
            );
            return {
              gate_results: results,
              gate_finished_at: ctx.store.now(),
              first_gate_passed:
                current.gate_runs === 1 ? gateRunPassed(results) : current.first_gate_passed,
            };
          }),
        progress: {
          saved: row.landing,
          save: (landing) => updateRow(ctx, landingId, () => ({ landing })),
        },
      };
      const item = await landWorkspace(
        ctx,
        owner,
        workspace,
        head.exit_code === 0 ? head.stdout.toString().trim() : undefined,
        commands,
      );
      if (!item) return;
      const current = ctx.store.must<Landing>('landings', landingId);
      const { conflicts, conflict_commits } = item as LandingItem & {
        conflicts?: string[];
        conflict_commits?: string[];
      };
      const state =
        item.state === 'landed' && item.from_sha === item.to_sha ? 'no_changes' : item.state;
      finish(
        {
          state,
          reason: item.reason,
          conflicts,
          conflict_commits,
          gate_results: item.gate_results ?? current.gate_results,
          from_sha: item.from_sha,
          to_sha: item.to_sha,
        },
        commands,
        state === 'landed' ? await listLandedCommits(row.root, item.from_sha!, item.to_sha!) : [],
      );
    },
  );
  while (!entered) {
    await Promise.race([landed, new Promise((resolve) => setTimeout(resolve, 250))]);
    if (!entered && !ctx.closing && cancelled()) {
      ended = true;
      return block('cancelled');
    }
  }
  await landed;
}

const runs = new WeakMap<ControlContext, Set<string>>();

export function runLanding(ctx: ControlContext, landingId: string, jobId: string): void {
  let running = runs.get(ctx);
  if (!running) runs.set(ctx, (running = new Set()));
  if (ctx.closing || running.has(jobId)) return;
  const row = ctx.store.get<Landing>('landings', landingId),
    workspace = row && ctx.store.get<Workspace>('workspaces', row.workspace_id);
  if (!row) {
    ctx.store.mark(jobId, 'done');
    return;
  }
  let commits: string[] | null = [];
  const finishAttempt: FinishLanding = (fields, commands, landedCommits) =>
    finish(ctx, landingId, jobId, commits, fields, commands, landedCommits);
  if (!workspace || workspace.removed_at !== undefined) {
    finishAttempt({ state: 'blocked', reason: 'workspace_missing' });
    return;
  }
  running.add(jobId);
  const work: Promise<void> = landBranch(ctx, landingId, finishAttempt, async (base) => {
    const result = await runGit(
      row.root,
      ['rev-list', `${base}..${workspace.provisioning!.base_ref}`],
      undefined,
      true,
    );
    commits =
      result.exit_code === 0 ? result.stdout.toString().trim().split('\n').filter(Boolean) : null;
  })
    .catch((error: unknown) => {
      if (ctx.closing) return;
      finishAttempt({
        state: 'blocked',
        reason: `landing_failed: ${(error as Error).message.split('\n')[0]}`,
      });
    })
    .finally(() => {
      running.delete(jobId);
      ctx.completions.delete(work);
      if (!ctx.closing) ctx.changed();
    });
  ctx.completions.add(work);
}

export function landingRead(ctx: ControlContext, principal: Principal, landingId: string): Landing {
  userOnly(principal);
  const row = ctx.store.get<Landing>('landings', landingId);
  if (!row) throw new DomainError('not_found', `No landing ${landingId}`);
  projectAccess(ctx, principal, row.project_id, 'project.landing.read');
  return row;
}

export function landingFind(
  ctx: ControlContext,
  principal: Principal,
  named: string,
  branch: string,
): Landing {
  userOnly(principal);
  const { root } = projectAtRoot(ctx, principal, named, 'project.landing.find');
  const row = ctx.store
    .list<Landing>('landings')
    .find(
      (each) =>
        each.root === root &&
        each.branch === branch &&
        (each.state === 'queued' || each.state === 'running'),
    );
  if (!row) throw new DomainError('not_found', `${branch} is not landing at ${root}`);
  return row;
}
