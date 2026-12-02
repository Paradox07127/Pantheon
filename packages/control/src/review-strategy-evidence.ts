import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import {
  DomainError,
  hash,
  id,
  requireThat,
  type Delivery,
  type DeliveryContract,
  type Principal,
  type Project,
  type Review,
  type ReviewExperiment,
  type Session,
  type SessionTurn,
  type ReviewStrategyAttestation,
  type ReviewStrategyEvidence,
  type ReviewStrategyEvidenceView,
  type ReviewStrategyMapping,
  type ReviewStrategySource,
} from '@pantheon/domain';
import { inputSchemas, type Command } from '@pantheon/protocol';
import {
  projectAccess,
  revision,
  userOnly,
  type ControlContext,
  type Handlers,
} from './context.js';
import { priorFindingsImplementationHash, reviewPromptHash } from './review-strategy-context.js';
import {
  providerIdentity,
  readReviewAttestation,
  readReviewRegistry,
} from './review-strategy-provider.js';

const family = 'delivery_review_followup';
const strategy = 'prior_findings_v1';
const validDigest = (s: string | undefined): s is string => !!s && /^[a-f0-9]{64}$/.test(s);
const reason = (error: unknown) =>
  error instanceof DomainError ? error.code : 'rsi_provider_unavailable';
function canonicalRoot(raw: string) {
  try {
    return realpathSync(raw);
  } catch {
    return undefined;
  }
}
function project(ctx: ControlContext, id: string) {
  const p = ctx.store.must<Project>('projects', id);
  requireThat(!p.removed_at, 'not_found', 'Project was removed.');
  return p;
}
function authorize(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
  action: string,
  c?: Command,
) {
  userOnly(p);
  requireThat(
    !p.session_id && !c?.from_session_id,
    'permission_denied',
    'Review strategies require a direct user request.',
  );
  projectAccess(ctx, p, projectId, action);
  return project(ctx, projectId);
}
function trustedRoots(ctx: ControlContext) {
  return [
    ...ctx.managedWorkspaceRoots,
    ...ctx.store
      .list<Project>('projects')
      .flatMap((p) => p.roots.flatMap((raw) => canonicalRoot(raw) ?? [])),
  ];
}
function registration(
  ctx: ControlContext,
  p: Project,
  raw: string,
  key: string,
  checks: string[],
  roots: string[],
) {
  const root = canonicalRoot(raw);
  requireThat(
    root && p.roots.some((r) => canonicalRoot(r) === root),
    'rsi_root_mismatch',
    'Select one of this project’s registered roots.',
  );
  const registry = readReviewRegistry(ctx.reviewStrategyProvider, roots);
  const entry = Object.hasOwn(registry, key) ? registry[key] : undefined;
  requireThat(entry, 'rsi_project_unregistered', 'The external project is not registered.');
  requireThat(
    canonicalRoot(entry.root) === root,
    'rsi_root_mismatch',
    'The external project points to a different root.',
  );
  const definitions = entry.checks ?? {};
  requireThat(
    new Set(checks).size === checks.length && checks.every((k) => Object.hasOwn(definitions, k)),
    'rsi_checks_missing',
    'Select distinct checks registered for this project.',
  );
  const required = checks.map((id) => ({ id, scope: definitions[id]!.scope }));
  const stat = statSync(root, { bigint: true });
  return {
    root,
    root_identity: `${stat.dev}:${stat.ino}`,
    checks: required,
    checks_hash: hash({
      root,
      external_project: key,
      environment: entry.environment_version ?? null,
      version_files: entry.version_files ?? [],
      checks: checks.map((id) => [id, definitions[id]]),
    }),
  };
}
function bind(ctx: ControlContext, m: ReviewStrategyMapping, roots: string[]) {
  const r = registration(
    ctx,
    project(ctx, m.project_id),
    m.root,
    m.external_project,
    m.required_checks,
    roots,
  );
  requireThat(
    r.root === m.root && r.root_identity === m.root_identity,
    'rsi_root_mismatch',
    'The mapped project directory changed.',
  );
  requireThat(
    r.checks_hash === m.checks_hash,
    'rsi_checks_missing',
    'Registered checks changed. Reconfirm the mapping.',
  );
  return r;
}

function source(
  ctx: ControlContext,
  projectId: string,
  review: Review | undefined,
): ReviewStrategySource | undefined {
  const e = review?.workflow_experiment;
  if (
    !review ||
    review.project_id !== projectId ||
    review.state !== 'completed' ||
    review.incomplete ||
    review.replacements?.length ||
    review.session_ids.length !== 1 ||
    review.runtimes.length !== 1 ||
    !review.range ||
    !review.delivery_id ||
    !review.delivery_contract_version ||
    !e ||
    e.arm !== 'prior_findings' ||
    !e.bytes_added ||
    !validDigest(e.implementation_hash) ||
    !validDigest(e.evidence_hash) ||
    !validDigest(e.prepared_prompt_hash) ||
    !validDigest(review.input_hash) ||
    review.input_hash !== e.prepared_prompt_hash
  )
    return;
  const d = ctx.store.get<Delivery>('deliveries', review.delivery_id);
  const exp = ctx.store.get<ReviewExperiment>('review_experiments', e.experiment_id);
  if (
    !d ||
    d.project_id !== projectId ||
    d.root !== review.range.source ||
    !exp ||
    exp.project_id !== projectId ||
    exp.policy !== strategy
  )
    return;
  const version = review.delivery_contract_version;
  const archived =
    d.contract?.version === version
      ? undefined
      : ctx.store
          .statement(
            'SELECT data FROM delivery_contract_versions WHERE delivery_id=? AND version=?',
          )
          .get(d.id, version);
  const contract =
    d.contract?.version === version
      ? d.contract
      : archived
        ? (JSON.parse(String(archived.data)) as DeliveryContract)
        : undefined;
  if (!contract?.accepted) return;
  const prev = ctx.store.get<Review>('reviews', e.previous_review_id);
  if (
    !prev ||
    prev.project_id !== projectId ||
    prev.delivery_id !== d.id ||
    prev.delivery_contract_version !== version ||
    prev.state !== 'completed' ||
    !prev.range ||
    prev.range.to_sha === review.range.to_sha
  )
    return;
  const s = ctx.store.get<Session>('sessions', review.session_ids[0]!);
  if (
    !s ||
    s.review_id !== review.id ||
    s.project_id !== projectId ||
    s.runtime !== review.runtimes[0] ||
    s.runtime !== d.reviewer ||
    !s.adapter_version ||
    !s.requested_model ||
    ['default', 'unknown', 'auto'].includes(s.requested_model.toLowerCase()) ||
    !s.requested_effort
  )
    return;
  const rows = ctx.store
    .statement(
      "SELECT data FROM session_turns WHERE data->>'$.project_id'=? AND data->>'$.session_id'=? AND data->>'$.dispatched_prompt_hash' IS NOT NULL LIMIT 2",
    )
    .all(projectId, s.id);
  if (rows.length !== 1) return;
  const turn = JSON.parse(String(rows[0]!.data)) as SessionTurn;
  const actualModel = turn.reported_model ?? (s.turn_count === 1 ? s.reported_model : undefined);
  if (
    !actualModel ||
    actualModel !== s.requested_model ||
    turn.state !== 'completed' ||
    turn.delivery !== 'delivered' ||
    turn.rolled_back ||
    !validDigest(turn.dispatched_prompt_hash) ||
    reviewPromptHash(turn.input) !== review.input_hash ||
    e.bytes_added < 1 ||
    e.bytes_added > Buffer.byteLength(turn.input) ||
    createHash('sha256')
      .update(Buffer.from(turn.input).subarray(0, e.bytes_added))
      .digest('hex') !== e.evidence_hash
  )
    return;
  const value = {
    project_id: projectId,
    root: d.root,
    family,
    strategy,
    experiment_id: exp.id,
    review_id: review.id,
    previous_review_id: prev.id,
    delivery_id: d.id,
    contract_version: version,
    contract_hash: hash(contract),
    range: { base: review.range.from_sha, head: review.range.to_sha },
    input_hash: review.input_hash,
    implementation_hash: e.implementation_hash,
    evidence_hash: e.evidence_hash,
    prepared_prompt_hash: e.prepared_prompt_hash,
    dispatched_prompt_hash: turn.dispatched_prompt_hash,
    runtime: s.runtime,
    adapter_version: s.adapter_version,
    model: actualModel,
    effort: s.requested_effort,
  } as const;
  return { ...value, source_hash: hash(value) };
}
function currentScope(
  ctx: ControlContext,
  m: ReviewStrategyMapping,
  cert: ReviewStrategyAttestation,
  roots: string[],
  r = bind(ctx, m, roots),
) {
  const src = source(ctx, m.project_id, ctx.store.get<Review>('reviews', cert.review_id));
  requireThat(
    src,
    'rsi_source_unavailable',
    'The completed production review lacks verifiable exposure, transport or runtime evidence.',
  );
  requireThat(
    cert.project_id === m.project_id &&
      cert.external_project === m.external_project &&
      cert.root === r.root &&
      src.root === r.root &&
      cert.family === src.family &&
      cert.strategy === src.strategy &&
      cert.implementation_hash === src.implementation_hash &&
      cert.implementation_hash === priorFindingsImplementationHash &&
      cert.source_hash === src.source_hash &&
      cert.runtime === src.runtime &&
      cert.model === src.model &&
      cert.effort === src.effort &&
      cert.adapter_version === src.adapter_version &&
      cert.checks_hash === m.checks_hash,
    'rsi_scope_mismatch',
    'The signed attestation does not match the mapped project and production review.',
  );
  requireThat(
    cert.checks.length === r.checks.length &&
      r.checks.every((c) => cert.checks.some((s) => s.id === c.id && s.scope === c.scope)),
    'rsi_checks_missing',
    'The attestation does not cover the exact registered checks.',
  );
  return src;
}
function eligibility(p: ReviewStrategyAttestation, now: number) {
  if (now < p.issued_at || now >= p.expires_at || p.expires_at - p.issued_at > 30 * 86400000)
    return 'rsi_expired';
  if (p.state !== 'active') return 'rsi_candidate_suspended';
  const runs = [p.source_run_id],
    receipts = [p.source_receipt_id],
    cases = [p.source_case_id],
    inputs: string[] = [];
  let win = false;
  for (const pair of p.pairs) {
    cases.push(pair.case_id);
    inputs.push(pair.input_hash);
    runs.push(pair.baseline_run_id, pair.treatment_run_id);
    receipts.push(pair.baseline_receipt_id, pair.treatment_receipt_id);
    if (
      pair.baseline === 'unknown' ||
      pair.treatment === 'unknown' ||
      (pair.baseline === 'pass' && pair.treatment === 'fail') ||
      !pair.cost_within_limit ||
      pair.new_misses !== 0 ||
      pair.new_false_blocks !== 0 ||
      pair.baseline_prompt_hash === pair.treatment_prompt_hash
    )
      return 'rsi_insufficient_evidence';
    if (pair.baseline === 'fail' && pair.treatment === 'pass') win = true;
  }
  if (
    p.pairs.length < 3 ||
    !win ||
    p.checks.some((c) => c.outcome !== 'pass') ||
    [runs, receipts, cases, inputs].some((a) => new Set(a).size !== a.length)
  )
    return 'rsi_insufficient_evidence';
}
function latestCertificate(
  ctx: ControlContext,
  mapping: ReviewStrategyMapping,
  attestation: ReviewStrategyAttestation,
  digest: string,
) {
  const newest = ctx.store
    .statement(
      "SELECT data->>'$.issued_at' AS issued_at,data->>'$.attestation_hash' AS hash FROM review_strategy_evidence WHERE data->>'$.project_id'=? AND data->>'$.mapping_revision'=? AND data->>'$.candidate_id'=? ORDER BY data->>'$.issued_at' DESC LIMIT 1",
    )
    .get(mapping.project_id, mapping.revision, attestation.candidate_id);
  requireThat(
    !newest ||
      Number(newest.issued_at) < attestation.issued_at ||
      (Number(newest.issued_at) === attestation.issued_at && newest.hash === digest),
    'rsi_attestation_invalid',
    'A newer or conflicting evaluator receipt is already recorded for this candidate.',
  );
}
function currentEvidence(
  ctx: ControlContext,
  m: ReviewStrategyMapping,
  ev: ReviewStrategyEvidence,
  roots: string[],
  registration?: ReturnType<typeof bind>,
) {
  requireThat(
    ev.project_id === m.project_id && ev.mapping_revision === m.revision,
    'rsi_scope_mismatch',
    'The evidence belongs to a previous mapping.',
  );
  const att = readReviewAttestation(ctx.reviewStrategyProvider, roots, ev.candidate_id);
  latestCertificate(ctx, m, att.payload, att.attestation_hash);
  requireThat(
    att.signer_hash === ev.signer_hash && att.attestation_hash === ev.attestation_hash,
    'rsi_attestation_invalid',
    'The evaluator changed this attestation. Verify the new receipt.',
  );
  currentScope(ctx, m, att.payload, roots, registration);
  const problem = eligibility(att.payload, ctx.store.now());
  requireThat(
    !problem,
    problem ?? 'rsi_insufficient_evidence',
    'The strategy is not currently eligible for adoption.',
  );
}
export function requireEligibleReviewStrategy(
  ctx: ControlContext,
  projectId: string,
  evidenceId: string,
) {
  const ev = ctx.store.must<ReviewStrategyEvidence>('review_strategy_evidence', evidenceId);
  const m = ctx.store.must<ReviewStrategyMapping>('review_strategy_mappings', projectId);
  currentEvidence(ctx, m, ev, trustedRoots(ctx));
  return ev;
}

export const reviewStrategyEvidenceHandlers: Handlers = {
  'review_strategy.map': (ctx, p, c) => {
    const input = inputSchemas['review_strategy.map'].parse(c.input);
    const pr = authorize(ctx, p, input.project_id, c.type, c);
    const old = ctx.store.get<ReviewStrategyMapping>('review_strategy_mappings', pr.id);
    revision(ctx, c, old);
    const checks = [...input.required_checks].sort();
    const r = registration(ctx, pr, input.root, input.external_project, checks, trustedRoots(ctx));
    const next: ReviewStrategyMapping = {
      id: pr.id,
      project_id: pr.id,
      revision: old?.revision ?? 1,
      root: r.root,
      external_project: input.external_project,
      domain: 'coding',
      family,
      required_checks: checks,
      checks_hash: r.checks_hash,
      root_identity: r.root_identity,
      mapped_at: ctx.store.now(),
    };
    if (
      old &&
      old.root === next.root &&
      old.external_project === next.external_project &&
      old.checks_hash === next.checks_hash &&
      old.root_identity === next.root_identity
    )
      return old;
    const saved = old
      ? ctx.store.update('review_strategy_mappings', next, old.revision)
      : ctx.store.insert('review_strategy_mappings', next);
    ctx.store.event('review_strategy.mapped', saved, pr.id, { mapping_id: saved.id }, c.command_id);
    return saved;
  },
  'review_strategy.verify': (ctx, p, c) => {
    const input = inputSchemas['review_strategy.verify'].parse(c.input);
    const pr = authorize(ctx, p, input.project_id, c.type, c);
    const m = ctx.store.must<ReviewStrategyMapping>('review_strategy_mappings', pr.id);
    revision(ctx, c, m);
    const roots = trustedRoots(ctx);
    const att = readReviewAttestation(ctx.reviewStrategyProvider, roots, input.candidate_id);
    requireThat(
      att.payload.review_id === input.review_id,
      'rsi_scope_mismatch',
      'The attestation is bound to a different review.',
    );
    currentScope(ctx, m, att.payload, roots);
    latestCertificate(ctx, m, att.payload, att.attestation_hash);
    const fail = eligibility(att.payload, ctx.store.now());
    const old = ctx.store
      .statement(
        "SELECT data FROM review_strategy_evidence WHERE data->>'$.project_id'=? AND data->>'$.mapping_revision'=? AND data->>'$.attestation_hash'=? AND data->>'$.signer_hash'=?",
      )
      .get(pr.id, m.revision, att.attestation_hash, att.signer_hash);
    if (old) {
      const ev = JSON.parse(String(old.data)) as ReviewStrategyEvidence;
      return { ...ev, eligible: !fail, reason: fail };
    }
    const value: ReviewStrategyEvidence = {
      ...att.payload,
      id: id(),
      revision: 1,
      mapping_revision: m.revision,
      attestation_hash: att.attestation_hash,
      signer_hash: att.signer_hash,
      signer_spki_der_base64: att.signer_spki_der_base64,
      signature_base64: att.signature_base64,
      eligible: !fail,
      ...(fail && { reason: fail }),
      verified_at: ctx.store.now(),
    };
    ctx.store.insert('review_strategy_evidence', value);
    ctx.store.event(
      'review_strategy.verified',
      value,
      pr.id,
      { evidence_id: value.id, eligible: value.eligible },
      c.command_id,
    );
    return value;
  },
};
export function projectReviewStrategyEvidence(
  ctx: ControlContext,
  p: Principal,
  projectId: string,
): Omit<ReviewStrategyEvidenceView, 'adoptions'> {
  const pr = authorize(ctx, p, projectId, 'project.review_strategy_evidence');
  const roots = trustedRoots(ctx),
    m = ctx.store.get<ReviewStrategyMapping>('review_strategy_mappings', projectId) ?? null;
  const view: Omit<ReviewStrategyEvidenceView, 'adoptions'> = {
    mapping: m,
    registrations: [],
    sources: [],
    evidence: [],
    provider_status: 'ready',
  };
  let bound: ReturnType<typeof bind> | undefined;
  try {
    const registry = readReviewRegistry(ctx.reviewStrategyProvider, roots);
    const ownRoots = new Set(pr.roots.map(canonicalRoot).filter(Boolean));
    for (const [key, val] of Object.entries(registry)) {
      const root = canonicalRoot(val.root);
      if (root && ownRoots.has(root))
        view.registrations.push({
          external_project: key,
          root,
          checks: Object.entries(val.checks ?? {}).map(([id, s]) => ({ id, scope: s.scope })),
        });
    }
    if (!m && !view.registrations.length) view.reason = 'rsi_project_unregistered';
    providerIdentity(ctx.reviewStrategyProvider, roots);
  } catch (err) {
    view.provider_status = 'unavailable';
    view.reason = reason(err);
  }
  if (m && view.provider_status === 'ready')
    try {
      bound = bind(ctx, m, roots);
    } catch (err) {
      view.reason = reason(err);
    }
  const reviews = ctx.store
    .statement(
      "SELECT data FROM reviews WHERE json_extract(data,'$.project_id')=? AND data->>'$.workflow_experiment.arm'='prior_findings' AND data->>'$.state'='completed' ORDER BY rowid DESC LIMIT 100",
    )
    .all(projectId);
  for (const row of reviews) {
    const s = source(ctx, projectId, JSON.parse(String(row.data)));
    if (s && (!m || s.root === m.root) && pr.roots.includes(s.root)) view.sources.push(s);
    if (view.sources.length >= 30) break;
  }
  const evidence = ctx.store
    .statement(
      "SELECT data FROM review_strategy_evidence WHERE data->>'$.project_id'=? ORDER BY rowid DESC LIMIT 30",
    )
    .all(projectId);
  for (const row of evidence) {
    const ev = JSON.parse(String(row.data)) as ReviewStrategyEvidence;
    if (view.provider_status === 'unavailable') {
      view.evidence.push({ ...ev, eligible: false, reason: view.reason });
      continue;
    }
    try {
      requireThat(m, 'rsi_scope_mismatch', 'Mapping missing.');
      currentEvidence(ctx, m, ev, roots, bound);
      view.evidence.push({ ...ev, eligible: true, reason: undefined });
    } catch (err) {
      view.evidence.push({ ...ev, eligible: false, reason: reason(err) });
    }
  }
  return view;
}
