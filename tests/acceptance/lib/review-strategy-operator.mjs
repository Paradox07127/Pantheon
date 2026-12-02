// Isolated offline operator. Its key stays in this process and never enters the project or daemon.
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { canonical, hash } from '@pantheon/domain';
const digest = (blob) => createHash('sha256').update(blob).digest('hex');
export function fixtureOperator(directory, root) {
  const publicDir = path.join(directory, 'provider'),
    registry = path.join(directory, 'registry.json'),
    keyFile = path.join(directory, 'key.pem');
  mkdirSync(publicDir, { recursive: true });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const scope =
    'Deterministic held-out fixture checks of prior finding context; no model efficacy or billing measurement';
  const checker = 'exact_review_context',
    external = 'trial-pantheon';
  const registryEntry = {
    root,
    environment_version: 'fixture-1',
    context: [],
    tools: [],
    version_files: [],
    checks: {
      [checker]: {
        kind: 'command',
        command: ['/bin/false'],
        scope,
        timeout_seconds: 5,
        inputs: [],
      },
    },
  };
  writeFileSync(registry, JSON.stringify({ projects: { [external]: registryEntry } }), {
    mode: 0o400,
  });
  writeFileSync(keyFile, publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o400 });
  const digestFiles = () =>
    Object.fromEntries(
      [
        registry,
        keyFile,
        ...readdirSync(publicDir)
          .sort()
          .map((n) => path.join(publicDir, n)),
      ].map((f) => [path.basename(f), digest(readFileSync(f))]),
    );
  function issue(source, mapping, id, options = {}, wrongSigner = false) {
    const now = Date.now();
    const cases = [
      { id: 'case-edge', escaped: true },
      { id: 'case-green', escaped: false },
      { id: 'case-normal', escaped: false },
    ];
    const pairs = cases.map((c, index) => {
      const common = { task: 'recheck submitted answer', case_id: c.id, case_index: index };
      const baseline = JSON.stringify(common),
        treatment = JSON.stringify({ ...common, prior: 'check escaped values' });
      const score = (prompt) =>
        !c.escaped || prompt.includes('check escaped values') ? 'pass' : 'fail';
      return {
        split: 'dev',
        case_id: c.id,
        input_hash: hash(common),
        baseline_run_id: 'base-run-' + index,
        treatment_run_id: 'treat-run-' + index,
        baseline_receipt_id: 'base-receipt-' + index,
        treatment_receipt_id: 'treat-receipt-' + index,
        baseline_prompt_hash: digest(baseline),
        treatment_prompt_hash: digest(treatment),
        baseline: score(baseline),
        treatment: score(treatment),
        cost_within_limit: true,
        new_misses: 0,
        new_false_blocks: 0,
      };
    });
    const payload = {
      schema_version: 1,
      state: 'active',
      project_id: source.project_id,
      external_project: external,
      root,
      family: source.family,
      strategy: source.strategy,
      runtime: source.runtime,
      adapter_version: source.adapter_version,
      model: source.model,
      effort: source.effort,
      implementation_hash: source.implementation_hash,
      source_hash: source.source_hash,
      review_id: source.review_id,
      source_case_id: 'source-case',
      source_run_id: 'source-run',
      source_receipt_id: 'source-receipt',
      candidate_id: id,
      candidate_hash: hash(['candidate', id, source.implementation_hash]),
      release_id: 'release-fixture-1',
      checks_hash: mapping.checks_hash,
      issued_at: now - 6000,
      expires_at: now + 2 * 86400000,
      checks: [{ id: checker, scope, outcome: 'pass' }],
      pairs,
      ...options,
    };
    const signingKey = wrongSigner ? generateKeyPairSync('ed25519').privateKey : privateKey;
    const signature = sign(null, Buffer.from(canonical(payload)), signingKey).toString('base64');
    writeFileSync(path.join(publicDir, id + '.json'), JSON.stringify({ payload, signature }), {
      mode: 0o400,
    });
    return payload;
  }
  return {
    external,
    checker,
    scope,
    env: {
      PANTHEON_RSI_REGISTRY: registry,
      PANTHEON_RSI_EVIDENCE_DIR: publicDir,
      PANTHEON_RSI_PUBLIC_KEY: keyFile,
    },
    issue,
    digestFiles,
    offline() {
      renameSync(publicDir, publicDir + '.offline');
    },
    online() {
      renameSync(publicDir + '.offline', publicDir);
    },
  };
}
