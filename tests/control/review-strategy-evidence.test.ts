import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  canonical,
  hash,
  id,
  type Delivery,
  type Review,
  type ReviewExperiment,
  type ReviewStrategyAttestation,
  type ReviewStrategyEvidence,
  type ReviewStrategyMapping,
  type Session,
  type SessionTurn,
} from '@pantheon/domain';
import { requireEligibleReviewStrategy } from '../../packages/control/dist/review-strategy-evidence.js';
import { priorFindingsImplementationHash } from '../../packages/control/dist/review-strategy-context.js';
import { user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

afterEach(() => vi.unstubAllEnvs());
async function setup() {
  const f = await workbenchFixture();
  const authority = path.join(f.root, 'evaluator');
  mkdirSync(authority);
  const registry = path.join(authority, 'projects.json'),
    pub = path.join(authority, 'issuer.pem');
  const keys = generateKeyPairSync('ed25519');
  const spec = {
    kind: 'readback',
    scope: 'Independently scored confirmed finding',
    command: ['/configured/evaluator', 'frozen'],
  };
  const project_id = f.project.id,
    key = 'fixture-project',
    checkId = 'review-confirmation';
  const register = (root: string, check = spec) =>
    writeFileSync(
      registry,
      JSON.stringify({ projects: { [key]: { root, checks: { [checkId]: check } } } }),
    );
  register(f.source);
  writeFileSync(pub, keys.publicKey.export({ format: 'pem', type: 'spki' }));
  vi.stubEnv('PANTHEON_RSI_REGISTRY', registry);
  vi.stubEnv('PANTHEON_RSI_PUBLIC_KEY', pub);
  vi.stubEnv('PANTHEON_RSI_EVIDENCE_DIR', authority);
  await f.restart();
  const query = () => f.control.projectReviewStrategyEvidence(user, project_id);
  const mapping = { project_id, root: f.source, external_project: key, required_checks: [checkId] };
  const map = (rev: number | null = null) =>
    f.call<ReviewStrategyMapping>('review_strategy.map', mapping, rev);
  const signed = map();
  const contract = {
    version: 1,
    criteria: ['Check output'],
    revised_at: 1,
    accepted: { by: user.id, at: 1 },
  };
  const d = f.store.insert<Delivery>('deliveries', {
    id: id(),
    revision: 1,
    project_id,
    root: f.source,
    branch: 'work',
    target_branch: 'main',
    title: 'Export branch',
    writer: 'writer',
    reviewer: 'fixture',
    created_at: 1,
    contract,
  });
  const exp = f.store.insert<ReviewExperiment>('review_experiments', {
    id: id(),
    revision: 1,
    project_id,
    label: 'Confirmed prior issues',
    policy: 'prior_findings_v1',
    started_at: 1,
    started_by: user.id,
    stopped_at: 2,
  });
  const sId = id();
  const prev = f.store.insert<Review>('reviews', {
    id: id(),
    revision: 1,
    project_id,
    delivery_id: d.id,
    delivery_contract_version: 1,
    range: { source: f.source, from_sha: 'a'.repeat(40), to_sha: 'b'.repeat(40) },
    round: 1,
    runtimes: ['fixture'],
    state: 'completed',
    session_ids: [],
    findings: [],
    verdicts: [{ runtime: 'fixture', verdict: 'fail', summary: 'Original output', at: 1 }],
  });
  const input = 'bounded previous finding plus review context';
  const inputHash = createHash('sha256').update(input).digest('hex');
  const review = f.store.insert<Review>('reviews', {
    ...prev,
    id: id(),
    round: 2,
    input_hash: inputHash,
    range: { ...prev.range!, to_sha: 'c'.repeat(40) },
    workflow_experiment: {
      experiment_id: exp.id,
      arm: 'prior_findings',
      previous_review_id: prev.id,
      bytes_added: 12,
      implementation_hash: priorFindingsImplementationHash,
      prepared_prompt_hash: inputHash,
      evidence_hash: createHash('sha256').update(Buffer.from(input).subarray(0, 12)).digest('hex'),
    },
    session_ids: [sId],
    verdicts: [
      { runtime: 'fixture', session_id: sId, verdict: 'pass', summary: 'Output confirmed', at: 2 },
    ],
  });
  f.store.insert<Session>('sessions', {
    id: sId,
    revision: 1,
    project_id,
    runtime: 'fixture',
    state: 'closed',
    turn_count: 1,
    requested_model: 'fixture-model',
    reported_model: 'fixture-model',
    requested_effort: 'medium',
    adapter_version: '1',
    review_id: review.id,
  });
  const turn = f.store.insert<SessionTurn>('session_turns', {
    id: id(),
    revision: 1,
    project_id,
    session_id: sId,
    input,
    kind: 'send',
    delivery: 'delivered',
    state: 'completed',
    dispatched_prompt_hash: hash('actual dispatched'),
    reported_model: 'fixture-model',
  });
  const src = query().sources[0]!;
  const now = f.store.now();
  const payload: ReviewStrategyAttestation = {
    schema_version: 1,
    state: 'active',
    project_id,
    external_project: key,
    root: f.source,
    family: src.family,
    strategy: src.strategy,
    runtime: src.runtime,
    adapter_version: src.adapter_version,
    model: src.model,
    effort: src.effort,
    implementation_hash: src.implementation_hash,
    source_hash: src.source_hash,
    review_id: src.review_id,
    source_case_id: 'source-case',
    source_run_id: 'source-run',
    source_receipt_id: 'source-receipt',
    candidate_id: 'review-support',
    candidate_hash: hash('candidate'),
    release_id: 'release-a',
    checks_hash: signed.checks_hash,
    issued_at: now - 10000,
    expires_at: now + 60000,
    checks: [{ id: checkId, scope: spec.scope, outcome: 'pass' }],
    pairs: [1, 2, 3].map((n) => ({
      split: 'dev',
      case_id: 'dev-' + n,
      input_hash: hash(['input', n]),
      baseline_run_id: 'base-' + n,
      treatment_run_id: 'trial-' + n,
      baseline_receipt_id: 'rcpt-base-' + n,
      treatment_receipt_id: 'rcpt-trial-' + n,
      baseline_prompt_hash: hash(['base-prompt', n]),
      treatment_prompt_hash: hash(['trial-prompt', n]),
      baseline: n === 1 ? 'fail' : 'pass',
      treatment: 'pass',
      cost_within_limit: true,
      new_misses: 0,
      new_false_blocks: 0,
    })),
  };
  const certificate = path.join(authority, payload.candidate_id + '.json');
  const publish = (value: ReviewStrategyAttestation, privateKey = keys.privateKey) =>
    writeFileSync(
      certificate,
      JSON.stringify({
        payload: value,
        signature: sign(null, Buffer.from(canonical(value)), privateKey).toString('base64'),
      }),
    );
  const verify = () =>
    f.call<ReviewStrategyEvidence>(
      'review_strategy.verify',
      { project_id, review_id: review.id, candidate_id: payload.candidate_id },
      signed.revision,
    );
  const eligible = (ev: ReviewStrategyEvidence) =>
    requireEligibleReviewStrategy(f.control['ctx'], project_id, ev.id);
  return {
    f,
    query,
    payload,
    publish,
    verify,
    eligible,
    turn,
    map,
    signed,
    register,
    spec,
    mapping,
    certificate,
    authority,
    registry,
  };
}

it('retains validated, project-bound evaluator evidence through restart and immediately reports authority loss', async () => {
  const {
    f,
    query,
    payload,
    publish,
    verify,
    eligible,
    turn,
    map,
    signed,
    register,
    spec,
    certificate,
  } = await setup();
  expect(query().provider_status).toBe('ready');
  expect(query().registrations).toHaveLength(1);
  expect(() => map()).toThrow();
  expect(map(signed.revision)).toMatchObject({ revision: signed.revision });
  publish(payload);
  const ev = verify();
  expect(ev.eligible).toBe(true);
  expect(verify().id).toBe(ev.id);
  await f.restart();
  expect(eligible(ev).id).toBe(ev.id);
  register(f.source, { ...spec, command: ['changed-checker'] });
  expect(() => eligible(ev)).toThrow();
  expect(query().evidence[0]?.reason).toBe('rsi_checks_missing');
  register(f.source);
  f.store.update('session_turns', { ...turn, state: 'failed' as const }, turn.revision);
  expect(query().evidence[0]?.reason).toBe('rsi_source_unavailable');
  renameSync(certificate, certificate + '.offline');
  expect(query().evidence[0]).toMatchObject({
    id: ev.id,
    eligible: false,
    reason: 'rsi_attestation_invalid',
  });
});

it('refuses unsigned, mismatched and foreign attestations and indirect principals', async () => {
  const { f, payload, publish, verify, query, register, mapping, signed } = await setup();
  const foreign = generateKeyPairSync('ed25519');
  publish(payload, foreign.privateKey);
  expect(verify).toThrow();
  publish({ ...payload, review_id: 'other' });
  expect(verify).toThrow();
  publish({ ...payload, source_hash: hash('unrelated') });
  expect(verify).toThrow();
  publish({ ...payload, project_id: 'someone-else' });
  expect(verify).toThrow();
  expect(query().evidence).toEqual([]);
  const principal = { id: 'model', role: 'reviewer' as const, project_id: f.project.id };
  expect(() => f.call('review_strategy.map', mapping, signed.revision, principal)).toThrow();
  register(f.root);
  expect(() => f.call('review_strategy.map', mapping, signed.revision)).toThrow();
  expect(query().reason).toBe('rsi_root_mismatch');
});

it('keeps the distinction between a signed negative result and permission to use the strategy, and prevents an older certification being replayed', async () => {
  const { query, publish, payload, verify, eligible } = await setup();
  publish(payload);
  const ok = verify();
  for (const [index, modifier] of (
    [
      (p: ReviewStrategyAttestation) => {
        p.pairs[1]!.case_id = p.source_case_id;
      },
      (p: ReviewStrategyAttestation) => {
        p.pairs[1]!.baseline_receipt_id = p.pairs[0]!.baseline_receipt_id;
      },
      (p: ReviewStrategyAttestation) => {
        p.pairs[2]!.treatment = 'fail';
      },
      (p: ReviewStrategyAttestation) => {
        p.pairs[2]!.cost_within_limit = null;
      },
      (p: ReviewStrategyAttestation) => {
        p.pairs[2]!.new_misses = 1;
      },
      (p: ReviewStrategyAttestation) => {
        p.pairs.pop();
      },
    ] as const
  ).entries()) {
    const bad = structuredClone(payload);
    bad.issued_at += index + 1;
    modifier(bad);
    publish(bad);
    expect(verify()).toMatchObject({ eligible: false, reason: 'rsi_insufficient_evidence' });
  }
  const suspended = { ...payload, issued_at: payload.issued_at + 15, state: 'suspended' as const };
  publish(suspended);
  expect(verify().reason).toBe('rsi_candidate_suspended');
  publish(payload);
  expect(verify).toThrow();
  expect(() => eligible(ok)).toThrow();
  expect(query().evidence.every((ev) => !ev.eligible)).toBe(true);
});

it('does not trust provider material from the project or client-specified paths', async () => {
  const { f, registry, query, authority, certificate, payload, verify } = await setup();
  const local = path.join(f.source, 'registry.json');
  renameSync(registry, local);
  symlinkSync(local, registry);
  expect(query()).toMatchObject({
    provider_status: 'unavailable',
    reason: 'rsi_provider_unavailable',
  });
  symlinkSync(local, certificate);
  expect(verify).toThrow();
  expect(() =>
    f.call('review_strategy.verify', {
      project_id: f.project.id,
      review_id: payload.review_id,
      candidate_id: '../registry',
      directory: authority,
    }),
  ).toThrow();
});

it('stops eligibility at expiry and refuses a changed authority until restart and a fresh verification', async () => {
  const { f, payload, publish, verify, eligible, authority, query } = await setup();
  publish(payload);
  const original = verify();
  const clock = vi.spyOn(f.store, 'now').mockReturnValue(payload.expires_at);
  expect(query().evidence[0]?.reason).toBe('rsi_expired');
  expect(() => eligible(original)).toThrow();
  clock.mockRestore();
  const replacement = generateKeyPairSync('ed25519');
  writeFileSync(
    path.join(authority, 'issuer.pem'),
    replacement.publicKey.export({ type: 'spki', format: 'pem' }),
  );
  publish(payload, replacement.privateKey);
  expect(query().provider_status).toBe('unavailable');
  expect(verify).toThrow();
  await f.restart();
  expect(() => eligible(original)).toThrow();
  const renewed = verify();
  expect(renewed.id).not.toBe(original.id);
  expect(renewed.signer_hash).not.toBe(original.signer_hash);
  expect(renewed.eligible).toBe(true);
  expect(renewed.signature_base64).not.toBe(original.signature_base64);
});

it('keeps the provider ready and remappable when the registered checks change under a mapping', async () => {
  const { query, map, signed, register, spec, f } = await setup();
  register(f.source, { ...spec, scope: 'A different confirmed finding' });
  const stale = query();
  expect(stale.provider_status).toBe('ready');
  expect(stale.reason).toBeDefined();
  expect(map(signed.revision).revision).toBeGreaterThan(signed.revision);
  expect(query().reason).toBeUndefined();
});

it('gives the prior-findings strategy the same implementation hash in every build', async () => {
  const built = await import('../../packages/control/dist/review-strategy-context.js');
  const source = await import('../../packages/control/src/review-strategy-context.js');
  expect(source.priorFindingsImplementationHash).toBe(built.priorFindingsImplementationHash);
});
