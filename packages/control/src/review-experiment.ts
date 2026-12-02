import {
  hash,
  id,
  requireThat,
  type Delivery,
  type Landing,
  type Principal,
  type Project,
  type Review,
  type ReviewExperiment,
  type ReviewExperimentExposure,
  type ReviewExperimentReport,
  type ReviewExperimentResult,
  type SessionTurn,
} from '@pantheon/domain';
import { inputSchemas } from '@pantheon/protocol';
import {
  insert,
  projectAccess,
  revision,
  userOnly,
  type ControlContext,
  type Handlers,
} from './context.js';
import { blockingUnresolved, failingVerdict, passingReviewers } from './review-verdict.js';
import { hasActiveReviewStrategy } from './review-strategy-adoption.js';
import {
  priorFindingsContext,
  priorFindingsImplementationHash,
  reviewPromptHash,
} from './review-strategy-context.js';

function projectFor(ctx: ControlContext, p: Principal, projectId: string, action: string) {
  userOnly(p);
  projectAccess(ctx, p, projectId, action);
  const project = ctx.store.must<Project>('projects', projectId);
  requireThat(project.removed_at === undefined, 'not_found', 'Project was removed');
}

const experiments = (ctx: ControlContext, project: string) =>
  ctx.store
    .statement(
      "SELECT data FROM review_experiments WHERE data->>'$.project_id'=? ORDER BY rowid DESC",
    )
    .all(project)
    .map((row) => JSON.parse(row.data as string) as ReviewExperiment);

export const reviewExperimentHandlers: Handlers = {
  'review_experiment.start': (ctx, p, command) => {
    const { project_id, label } = inputSchemas['review_experiment.start'].parse(command.input);
    projectFor(ctx, p, project_id, command.type);
    revision(ctx, command);
    requireThat(
      !experiments(ctx, project_id).some((row) => row.stopped_at === undefined),
      'resource_busy',
      'Stop the active review experiment before starting another.',
    );
    requireThat(
      !hasActiveReviewStrategy(ctx, project_id),
      'resource_busy',
      'Revoke the active project strategy before beginning a project-wide experiment.',
    );
    return insert<ReviewExperiment>(
      ctx,
      'review_experiments',
      {
        id: id(),
        revision: 1,
        project_id,
        label,
        policy: 'prior_findings_v1',
        started_at: ctx.store.now(),
        started_by: p.id,
      },
      'review_experiment.started',
      project_id,
      command.command_id,
    );
  },
  'review_experiment.stop': (ctx, p, command) => {
    userOnly(p);
    const { experiment_id } = inputSchemas['review_experiment.stop'].parse(command.input);
    const row = ctx.store.must<ReviewExperiment>('review_experiments', experiment_id);
    projectFor(ctx, p, row.project_id, command.type);
    revision(ctx, command, row);
    requireThat(
      row.stopped_at === undefined,
      'invalid_state',
      'This review experiment already ended.',
    );
    const stopped = ctx.store.update(
      'review_experiments',
      { ...row, stopped_at: ctx.store.now() },
      row.revision,
    );
    ctx.store.event('review_experiment.stopped', stopped, row.project_id, {}, command.command_id);
    return stopped;
  },
};

export function reviewExperimentContext(
  ctx: ControlContext,
  delivery: Delivery,
  reviews: readonly Review[],
  head: string,
  maxBytes: number,
  basePrompt: string,
): { exposure: ReviewExperimentExposure; context: string } | undefined {
  const version = delivery.contract?.version;
  if (!version) return;
  const experiment = experiments(ctx, delivery.project_id).find(
    (row) => row.stopped_at === undefined,
  );
  if (!experiment) return;
  const candidate = priorFindingsContext(delivery, reviews, head, maxBytes);
  if (!candidate) return;
  const arm =
    parseInt(hash([experiment.id, delivery.id, version])[0]!, 16) < 8
      ? 'control'
      : 'prior_findings';
  const context = arm === 'prior_findings' ? candidate.context : '';
  return {
    exposure: {
      experiment_id: experiment.id,
      arm,
      previous_review_id: candidate.previous_review_id,
      bytes_added: Buffer.byteLength(context),
      implementation_hash: priorFindingsImplementationHash,
      evidence_hash: candidate.evidence_hash,
      prepared_prompt_hash: reviewPromptHash(context + basePrompt),
    },
    context,
  };
}

function observedTokens(turns: SessionTurn[]) {
  if (turns.length === 0 || turns.some((t) => !t.usage || t.usage.tokens_unreported))
    return { input_tokens: null, output_tokens: null };
  return {
    input_tokens: turns.reduce((sum, t) => sum + t.usage!.input_tokens, 0),
    output_tokens: turns.reduce((sum, t) => sum + t.usage!.output_tokens, 0),
  };
}

const emptyArm = () => ({
  enrolled: 0,
  settled: 0,
  passed: 0,
  gate_failed: 0,
  landed: 0,
  measured_tokens: 0,
  input_tokens: 0,
  output_tokens: 0,
});

export function projectReviewExperiments(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
): ReviewExperimentReport[] {
  projectFor(ctx, p, projectId, 'project.review_experiments');
  const reports = experiments(ctx, projectId).map((experiment) => ({
    experiment,
    arms: { control: emptyArm(), prior_findings: emptyArm() },
    recent: [] as ReviewExperimentResult[],
  }));
  if (!reports.length) return reports;
  const keyed = new Map(reports.map((r) => [r.experiment.id, r]));
  const reviewRows = ctx.store
    .statement(
      "SELECT data FROM reviews WHERE json_extract(data,'$.project_id')=? AND data->>'$.workflow_experiment.experiment_id' IS NOT NULL ORDER BY rowid",
    )
    .all(projectId);
  const turns = ctx.store
    .list<SessionTurn>('session_turns')
    .filter((t) => t.project_id === projectId);
  const landings = ctx.store.list<Landing>('landings').filter((l) => l.project_id === projectId);
  const sampled = new Set<string>();
  for (const row of reviewRows) {
    const review = JSON.parse(row.data as string) as Review;
    const exposure = review.workflow_experiment!;
    const report = keyed.get(exposure.experiment_id);
    if (
      !report ||
      !review.delivery_id ||
      !review.range ||
      review.delivery_contract_version === undefined
    )
      continue;
    const sample = JSON.stringify([
      report.experiment.id,
      review.delivery_id,
      review.delivery_contract_version,
    ]);
    if (sampled.has(sample)) continue;
    sampled.add(sample);
    const gate = landings.filter(
      (l) => l.delivery_review_id === review.id && l.delivery_id === review.delivery_id,
    );
    const result: ReviewExperimentResult = {
      review_id: review.id,
      delivery_id: review.delivery_id,
      head_sha: review.range.to_sha,
      contract_version: review.delivery_contract_version,
      exposure,
      state:
        review.state === 'running'
          ? 'running'
          : passingReviewers(review).length
            ? 'passed'
            : failingVerdict(review) || review.findings.some(blockingUnresolved)
              ? 'changes_requested'
              : 'incomplete',
      gate_failed: gate.some((l) => l.state === 'blocked' && l.reason === 'gate_failed'),
      landed_sha: gate.find((l) => l.state === 'landed')?.to_sha ?? null,
      ...observedTokens(turns.filter((t) => review.session_ids.includes(t.session_id))),
    };
    const arm = report.arms[exposure.arm];
    arm.enrolled++;
    arm.settled += Number(result.state !== 'running');
    arm.passed += Number(result.state === 'passed');
    arm.gate_failed += Number(result.gate_failed);
    arm.landed += Number(result.landed_sha !== null);
    if (result.input_tokens !== null && result.output_tokens !== null) {
      arm.measured_tokens++;
      arm.input_tokens += result.input_tokens;
      arm.output_tokens += result.output_tokens;
    }
    report.recent.unshift(result);
    if (report.recent.length > 30) report.recent.pop();
  }
  return reports;
}
