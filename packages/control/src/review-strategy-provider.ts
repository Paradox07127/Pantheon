import { createHash, createPublicKey, verify } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import {
  canonical,
  DomainError,
  hash,
  requireThat,
  type ReviewStrategyAttestation,
} from '@pantheon/domain';
import { z } from 'zod';
import { inside } from './context.js';

const label = z.string().min(1).max(200);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const outcome = z.enum(['pass', 'fail', 'unknown']);
const number = z.number().int().nonnegative();
const check = z.strictObject({ id: label, scope: z.string().min(1).max(512), outcome });
const pair = z.strictObject({
  split: z.literal('dev'),
  case_id: label,
  input_hash: digest,
  baseline_run_id: label,
  treatment_run_id: label,
  baseline_receipt_id: label,
  treatment_receipt_id: label,
  baseline_prompt_hash: digest,
  treatment_prompt_hash: digest,
  baseline: outcome,
  treatment: outcome,
  cost_within_limit: z.boolean().nullable(),
  new_misses: number.nullable(),
  new_false_blocks: number.nullable(),
});
const attestation = z.strictObject({
  schema_version: z.literal(1),
  state: z.enum(['active', 'suspended']),
  project_id: label,
  external_project: label,
  root: z.string().min(1).max(4096),
  family: z.literal('delivery_review_followup'),
  strategy: z.literal('prior_findings_v1'),
  runtime: label,
  adapter_version: label,
  model: label,
  effort: label,
  implementation_hash: digest,
  source_hash: digest,
  review_id: label,
  source_case_id: label,
  source_run_id: label,
  source_receipt_id: label,
  candidate_id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  candidate_hash: digest,
  release_id: label,
  checks_hash: digest,
  issued_at: number,
  expires_at: number,
  checks: z.array(check).min(1).max(12),
  pairs: z.array(pair).max(24),
});
const envelope = z.strictObject({
  payload: attestation,
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
});

interface Config {
  registry?: string;
  directory?: string;
  publicKey?: string;
  pinnedSigner?: string;
}
export function reviewStrategyProviderConfig(roots: readonly string[]): Config {
  const config: Config = {
    registry: process.env.PANTHEON_RSI_REGISTRY,
    directory: process.env.PANTHEON_RSI_EVIDENCE_DIR,
    publicKey: process.env.PANTHEON_RSI_PUBLIC_KEY,
  };
  if (config.publicKey) {
    try {
      config.pinnedSigner = issuer(
        config.publicKey,
        roots.map((root) => {
          try {
            return realpathSync(root);
          } catch {
            return path.resolve(root);
          }
        }),
      ).signer_hash;
    } catch {}
  }
  return config;
}
const unavailable = () =>
  new DomainError(
    'rsi_provider_unavailable',
    'The configured read-only RSI provider is unavailable.',
  );
function trustedPath(file: string | undefined, roots: readonly string[]) {
  if (!file || !path.isAbsolute(file)) throw unavailable();
  const resolved = realpathSync(file);
  if (lstatSync(file).isSymbolicLink() || roots.some((root) => inside(root, resolved)))
    throw unavailable();
  return resolved;
}
function readFile(file: string, max: number) {
  const expected = lstatSync(file, { bigint: true });
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (
      !stat.isFile() ||
      stat.size < 1n ||
      stat.size > BigInt(max) ||
      expected.dev !== stat.dev ||
      expected.ino !== stat.ino ||
      realpathSync(file) !== file
    )
      throw unavailable();
    const buf = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, offset);
      if (!n) throw unavailable();
      offset += n;
    }
    const after = lstatSync(file, { bigint: true });
    if (
      after.dev !== stat.dev ||
      after.ino !== stat.ino ||
      after.mtimeNs !== stat.mtimeNs ||
      after.size !== stat.size ||
      realpathSync(file) !== file
    )
      throw unavailable();
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}
function issuer(file: string | undefined, roots: readonly string[]) {
  const pem = readFile(trustedPath(file, roots), 8192);
  if (!pem.startsWith('-----BEGIN PUBLIC KEY-----')) throw unavailable();
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw unavailable();
  return {
    key,
    signer_hash: createHash('sha256')
      .update(key.export({ type: 'spki', format: 'der' }))
      .digest('hex'),
  };
}
const entrySchema = z.object({
  root: z.string().min(1),
  checks: z
    .record(z.string(), z.object({ scope: z.string().min(1).max(512) }).passthrough())
    .optional(),
  environment_version: z.string().optional(),
  version_files: z.array(z.string()).optional(),
});
export function readReviewRegistry(config: Config, roots: readonly string[]) {
  try {
    const raw = JSON.parse(readFile(trustedPath(config.registry, roots), 4 * 1024 * 1024));
    return z.object({ projects: z.record(z.string(), entrySchema) }).parse(raw).projects;
  } catch {
    throw unavailable();
  }
}
export function providerIdentity(config: Config, roots: readonly string[]) {
  try {
    const identity = issuer(config.publicKey, roots);
    if (identity.signer_hash !== config.pinnedSigner) throw unavailable();
    const directory = trustedPath(config.directory, roots);
    if (!statSync(directory).isDirectory()) throw unavailable();
    return {
      ...identity,
      directory,
    };
  } catch {
    throw unavailable();
  }
}
export function readReviewAttestation(config: Config, roots: readonly string[], candidate: string) {
  const { key, directory, signer_hash } = providerIdentity(config, roots);
  requireThat(
    /^[A-Za-z0-9_-]{1,100}$/.test(candidate),
    'rsi_attestation_invalid',
    'Invalid candidate identifier.',
  );
  try {
    const cert = envelope.parse(
      JSON.parse(readFile(path.join(directory, candidate + '.json'), 256 * 1024)),
    );
    if (
      !verify(
        null,
        Buffer.from(canonical(cert.payload)),
        key,
        Buffer.from(cert.signature, 'base64'),
      ) ||
      cert.payload.candidate_id !== candidate
    )
      throw new Error();
    return {
      payload: cert.payload satisfies ReviewStrategyAttestation,
      attestation_hash: hash(cert.payload),
      signer_hash,
      signer_spki_der_base64: key.export({ type: 'spki', format: 'der' }).toString('base64'),
      signature_base64: cert.signature,
    };
  } catch {
    throw new DomainError(
      'rsi_attestation_invalid',
      'The candidate has no valid attestation from the configured evaluator.',
    );
  }
}
