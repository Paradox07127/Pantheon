import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  ReviewStrategyAdoption,
  ReviewStrategyEvidence,
  ReviewStrategyEvidenceView,
  ReviewStrategyMapping,
  ReviewStrategySource,
} from '@pantheon/domain';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Select } from '@/components/Select';
import { ReviewReceipt } from '@/screens/project/BranchReview';
import { ReviewStrategyEvidencePanel } from '@/screens/project/ReviewStrategyEvidence';
import { ReviewStrategyPanel } from '@/screens/project/ReviewStrategyPanel';
import { find, mount, nodes, text, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';

const mock = vi.hoisted(() => ({ run: vi.fn(), reload: vi.fn() }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/commands', () => ({ runCommand: mock.run }));

const mapping: ReviewStrategyMapping = {
  id: 'mapping',
  revision: 5,
  project_id: 'p',
  root: '/repo',
  external_project: 'registered',
  domain: 'coding',
  family: 'delivery_review_followup',
  required_checks: ['external-oracle'],
  checks_hash: 'checks',
  root_identity: 'inode',
  mapped_at: 10,
};
const source: ReviewStrategySource = {
  project_id: 'p',
  root: '/repo',
  family: 'delivery_review_followup',
  strategy: 'prior_findings_v1',
  experiment_id: 'trial',
  review_id: 'source-review',
  previous_review_id: 'rejected',
  delivery_id: 'delivery',
  contract_version: 3,
  contract_hash: 'contract',
  range: { base: 'from', head: 'head' },
  input_hash: 'input',
  implementation_hash: 'implementation',
  evidence_hash: 'added',
  prepared_prompt_hash: 'prepared',
  dispatched_prompt_hash: 'actual',
  runtime: 'claude',
  adapter_version: '1',
  model: 'real-model',
  effort: 'high',
  source_hash: 'source-digest',
};
const proof = (): ReviewStrategyEvidence => ({
  schema_version: 1,
  state: 'active',
  id: 'proof',
  revision: 8,
  project_id: 'p',
  external_project: 'registered',
  root: '/repo',
  family: 'delivery_review_followup',
  strategy: 'prior_findings_v1',
  runtime: 'claude',
  adapter_version: '1',
  model: 'real-model',
  effort: 'high',
  implementation_hash: 'implementation',
  source_hash: 'source-digest',
  review_id: 'source-review',
  source_case_id: 'source-case',
  source_run_id: 'source-run',
  source_receipt_id: 'source-receipt',
  candidate_id: 'candidate',
  candidate_hash: 'candidate-digest',
  release_id: 'release',
  checks_hash: 'checks',
  issued_at: 10,
  expires_at: Date.now() + 2 * 86400000,
  checks: [{ id: 'external-oracle', scope: 'sealed truth', outcome: 'pass' }],
  pairs: [
    {
      split: 'dev',
      case_id: 'other-case',
      input_hash: 'pair-input',
      baseline_run_id: 'base-run',
      treatment_run_id: 'test-run',
      baseline_receipt_id: 'base-receipt',
      treatment_receipt_id: 'test-receipt',
      baseline_prompt_hash: 'base-prompt',
      treatment_prompt_hash: 'test-prompt',
      baseline: 'fail',
      treatment: 'pass',
      cost_within_limit: null,
      new_misses: 0,
      new_false_blocks: null,
    },
  ],
  mapping_revision: 5,
  verified_at: 12,
  signer_hash: 'trusted-key',
  signer_spki_der_base64: 'dGVzdC1wdWJsaWMta2V5',
  signature_base64: 'dGVzdC1zaWduYXR1cmU=',
  attestation_hash: 'signed-digest',
  eligible: true,
});
const view = (): ReviewStrategyEvidenceView => ({
  mapping: null,
  provider_status: 'ready',
  registrations: [
    {
      external_project: 'registered',
      root: '/repo',
      checks: [{ id: 'external-oracle', scope: 'sealed truth' }],
    },
  ],
  sources: [{ ...source }],
  evidence: [],
  adoptions: [],
});
const read = (v: ReviewStrategyEvidenceView) => ({
  read: v,
  error: null,
  unavailable: false,
  loading: false,
  stale: false,
  reload: mock.reload,
});
const key = (id: string) => zh('project.strategy.' + id);
const button = (tree: ReactNode, id: string) =>
  find(tree, (n) => n.type === 'button' && text(n) === key(id));
const hasButton = (tree: ReactNode, id: string) =>
  nodes(tree).some((n) => n.type === 'button' && text(n) === key(id));
beforeEach(() => {
  mock.run.mockReset();
  mock.reload.mockClear();
});
afterEach(unmountAll);

it('maps only registered checks and verifies the chosen source using only the candidate identifier', async () => {
  const v = view();
  const h = mount(() =>
    ReviewStrategyPanel({ projectId: 'p', experimentActive: false, read: read(v) }),
  );
  expect(text(h.value)).toContain(key('unmapped'));
  expect(button(h.value, 'connect').props.disabled).toBe(true);
  expect(mock.run).not.toHaveBeenCalled();
  find(
    h.value,
    (n) => n.props.type === 'checkbox' && n.props['aria-label'] === 'external-oracle',
  ).props.onChange({ target: { checked: true } });
  h.render();
  mock.run.mockResolvedValue({ ok: true, value: mapping });
  await find(h.value, (n) => n.type === 'form').props.onSubmit({ preventDefault() {} });
  expect(mock.run.mock.calls).toEqual([
    [
      'review_strategy.map',
      {
        project_id: 'p',
        root: '/repo',
        external_project: 'registered',
        required_checks: ['external-oracle'],
      },
      null,
    ],
  ]);
  v.mapping = mapping;
  h.render();
  find(h.value, (n) => n.type === Select && n.props['aria-label'] === key('source')).props.onChange(
    'source-review',
  );
  h.render();
  const candidate = () => find(h.value, (n) => n.type === 'input' && n.props.maxLength === 100);
  candidate().props.onChange({ target: { value: '{"eligible":true}' } });
  h.render();
  expect(button(h.value, 'verify').props.disabled).toBe(true);
  candidate().props.onChange({ target: { value: 'candidate' } });
  h.render();
  expect(text(h.value)).toContain('prepared');
  expect(text(h.value)).toContain('actual');
  mock.run.mockResolvedValue({ ok: true, value: proof() });
  await find(h.value, (n) => n.type === 'form').props.onSubmit({ preventDefault() {} });
  expect(mock.run.mock.calls[1]).toEqual([
    'review_strategy.verify',
    { project_id: 'p', review_id: 'source-review', candidate_id: 'candidate' },
    5,
  ]);
  v.evidence = [proof()];
  v.mapping = { ...mapping, revision: 6 };
  h.render();
  expect(button(h.value, 'verify').props.disabled).toBe(true);
});

it('shows unavailable or unregistered evaluation separately from a project mapping and makes no external write on opening', () => {
  const v = view();
  v.registrations = [];
  v.provider_status = 'unavailable';
  v.reason = 'rsi_provider_unavailable';
  const h = mount(() =>
    ReviewStrategyPanel({ projectId: 'p', experimentActive: false, read: read(v) }),
  );
  expect(text(h.value)).toContain('受信任的 RSI 评估服务不可用');
  expect(hasButton(h.value, 'connect')).toBe(false);
  v.provider_status = 'ready';
  v.reason = 'rsi_project_unregistered';
  h.render();
  expect(text(h.value)).toContain('独立检查');
  expect(mock.run).not.toHaveBeenCalled();
});

it('shows signed provenance and protects explicit local adoption against invalid limits, provider loss and concurrent evidence replacement', async () => {
  const v = view();
  v.mapping = mapping;
  v.evidence = [proof()];
  const request = vi.fn().mockResolvedValue(true);
  let experimentActive = true;
  const h = mount(() =>
    ReviewStrategyEvidencePanel({
      projectId: 'p',
      view: v,
      locked: false,
      error: '',
      clearError: vi.fn(),
      experimentActive,
      request,
    }),
  );
  expect(hasButton(h.value, 'preview')).toBe(false);
  experimentActive = false;
  h.render();
  const block = find(h.value, (n) => typeof n.type === 'function' && n.type.name === 'Proof');
  const details = text((block.type as Function)(block.props));
  expect(details).toContain('source-receipt');
  expect(details).toContain('external-oracle');
  expect(details).toContain('sealed truth');
  expect(details).toContain('other-case');
  expect(details).toContain('test-receipt');
  expect(details).toContain('未知');
  button(h.value, 'preview').props.onClick();
  h.render();
  const dialog = () => find(h.value, (n) => n.type === ConfirmDialog);
  const quantity = () => find(dialog(), (n) => n.props.type === 'number');
  const expiry = () => find(dialog(), (n) => n.props.type === 'datetime-local');
  quantity().props.onChange({ target: { value: '101' } });
  h.render();
  expect(dialog().props.disabled).toBe(true);
  quantity().props.onChange({ target: { value: '4' } });
  h.render();
  const deadline = expiry().props.value;
  expiry().props.onChange({ target: { value: '2000-01-01T12:00:00' } });
  h.render();
  expect(dialog().props.disabled).toBe(true);
  expiry().props.onChange({ target: { value: deadline } });
  v.provider_status = 'unavailable';
  h.render();
  expect(dialog().props.disabled).toBe(true);
  v.provider_status = 'ready';
  v.evidence[0] = { ...v.evidence[0]!, revision: 9, attestation_hash: 'changed' };
  h.render();
  expect(dialog().props.disabled).toBe(true);
  dialog().props.onConfirm();
  expect(request).not.toHaveBeenCalled();
  dialog().props.onOpenChange(false);
  h.render();
  button(h.value, 'preview').props.onClick();
  h.render();
  const approvedDeadline = expiry().props.value;
  quantity().props.onChange({ target: { value: '2' } });
  h.render();
  dialog().props.onConfirm();
  await vi.waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      'review_strategy.adopt',
      {
        project_id: 'p',
        evidence_id: 'proof',
        max_uses: 2,
        expires_at: new Date(approvedDeadline).getTime(),
      },
      9,
    ),
  );
});

it('allows local rollback while offline and keeps individual applied and skipped review receipts reachable', async () => {
  const v = view();
  v.mapping = mapping;
  v.provider_status = 'unavailable';
  v.evidence = [{ ...proof(), eligible: false, reason: 'rsi_provider_unavailable' }];
  const row: ReviewStrategyAdoption = {
    id: 'adopted',
    revision: 11,
    project_id: 'p',
    root: '/repo',
    evidence_id: 'proof',
    evidence_revision: 8,
    candidate_id: 'candidate',
    release_id: 'release',
    runtime: 'claude',
    adapter_version: '1',
    model: 'real-model',
    effort: 'high',
    implementation_hash: 'implementation',
    adopted_at: 5,
    adopted_by: 'human',
    expires_at: Date.now() + 86400000,
    max_uses: 3,
    used_count: 2,
    status: 'invalid',
    recent_uses: [
      {
        review_id: 'applied-review',
        delivery_id: 'd',
        head_sha: 'sha-one',
        at: 6,
        state: 'applied',
      },
      {
        review_id: 'skipped-review',
        delivery_id: 'd',
        head_sha: 'sha-two',
        at: 7,
        state: 'skipped',
        reason: 'review_strategy_runtime_changed',
      },
    ],
  };
  v.adoptions = [row];
  const request = vi.fn().mockResolvedValue(true);
  const h = mount(() =>
    ReviewStrategyEvidencePanel({
      projectId: 'p',
      view: v,
      locked: false,
      error: '',
      clearError: vi.fn(),
      experimentActive: false,
      request,
    }),
  );
  expect(hasButton(h.value, 'preview')).toBe(false);
  expect(text(h.value)).toContain('已占用 2/3 次，当前可用 0 次');
  find(h.value, (n) => n.type === 'button' && text(n).includes('skipped-review')).props.onClick();
  h.render();
  expect(find(h.value, (n) => n.type === ReviewReceipt).props.id).toBe('skipped-review');
  button(h.value, 'revoke').props.onClick();
  expect(request.mock.calls).toEqual([['review_strategy.revoke', { adoption_id: 'adopted' }, 11]]);
  row.status = 'revoked';
  row.revoked_at = 10;
  row.revoked_by = 'human';
  h.render();
  expect(hasButton(h.value, 'revoke')).toBe(false);
  expect(text(h.value)).toContain('恢复普通复审');
  expect(text(h.value)).toContain('applied-review');
});
