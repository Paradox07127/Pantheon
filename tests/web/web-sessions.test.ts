import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Review, ReviewFinding, Session } from '@pantheon/domain';
import type { SessionGates, WorkbenchSession } from '@pantheon/protocol';
import type { DaemonEvent } from '@/data/sync';
import { mergeBlock, pendingPermissions } from '@/screens/sessions/model';
import { ChecksTab, ReviewTab } from '@/screens/sessions/panel';
import { PermissionCard, QuestionRequest, SessionCompose } from '@/screens/sessions/SessionsScreen';
import { zh, zhf } from './i18n-setup.js';

const session = (
  id: string,
  state: WorkbenchSession['state'],
  extra: Partial<WorkbenchSession> = {},
): WorkbenchSession => ({
  id,
  created_at: '2026-01-01T00:00:00.000Z',
  title: `title of ${id}`,
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: `workspace-${id}`,
  workspace_kind: 'linked_worktree',
  state,
  waiting: state === 'waiting' ? 1 : 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-01-01T00:00:00.000Z',
  changes: null,
  merge: null,
  ...extra,
});

let sequence = 0;
const event = (kind: string, aggregate_id: string, payload: unknown = {}): DaemonEvent => ({
  sequence: ++sequence,
  event_id: `event-${sequence}`,
  kind,
  aggregate_id,
  aggregate_revision: sequence,
  project_id: 'project',
  causation_id: '',
  created_at: sequence,
  payload,
});

describe('pending permissions', () => {
  it('keeps the session permission requests that no later event answered', () => {
    const events = [
      event('approval.requested', 'approval-1', {
        id: 'approval-1',
        kind: 'permission',
        session_id: 'session-a',
        tool: 'Bash',
        state: 'pending',
      }),
      event('approval.requested', 'approval-2', {
        id: 'approval-2',
        kind: 'permission',
        session_id: 'session-a',
        tool: 'WebFetch',
        state: 'pending',
      }),
      event('approval.requested', 'approval-3', {
        id: 'approval-3',
        kind: 'permission',
        session_id: 'session-b',
        tool: 'Edit',
        state: 'pending',
      }),
      event('approval.resolved', 'approval-1', {
        id: 'approval-1',
        kind: 'permission',
        session_id: 'session-a',
        tool: 'Bash',
        state: 'approved',
      }),
    ];
    expect(pendingPermissions(events, 'session-a')).toEqual([
      { id: 'approval-2', tool: 'WebFetch', revision: events[1]!.aggregate_revision },
    ]);
  });
});

describe('permission and question cards', () => {
  const needs = { items: [], loading: false, error: null, reload: () => {} };
  const bash = { id: 'approval-1', tool: 'Bash', revision: 1 };
  const rule = 'Bash(pnpm test:*)';
  const card = (props: Partial<Parameters<typeof PermissionCard>[0]>) =>
    renderToStaticMarkup(createElement(PermissionCard, { permission: bash, needs, ...props }));
  const buttons = (html: string) =>
    [...html.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map(([, label]) => label);
  const disabled = (id: string) =>
    new RegExp(`<button[^>]*aria-disabled="true"[^>]*>${zh(id)}</button>`);
  const allowMore = (html: string) =>
    html.match(
      new RegExp(
        `<button[^>]*aria-label="${zhf('sessions.card.allowMore', { tool: 'Bash' })}"[^>]*>`,
      ),
    )?.[0];
  it('offers allow once, allow for the session and deny on a permission card', () => {
    const html = card({ permission: { ...bash, rule } });
    expect(buttons(html)).toEqual([zh('sessions.card.allowOnce'), zh('sessions.card.deny')]);
    expect(allowMore(html)).toBeDefined();
    expect(html).toContain('class="btn pri"');
    expect(html).not.toContain(zh('sessions.card.denyReason'));
  });

  it('keeps approval off while nothing identifies what the request would run', () => {
    const html = card({ permission: { ...bash, rule } });
    expect(html).toMatch(disabled('sessions.card.allowOnce'));
    expect(allowMore(html)).toMatch(/disabled/);
    expect(html).not.toMatch(disabled('sessions.card.deny'));
  });

  it('shows the questions, options and a free answer field and waits for every answer', () => {
    const html = renderToStaticMarkup(
      createElement(QuestionRequest, {
        permission: {
          id: 'approval-ask',
          tool: 'AskUserQuestion',
          revision: 1,
          questions: [
            {
              question: 'Which package manager?',
              header: 'Tooling',
              options: [
                { label: 'pnpm', description: 'Workspace default' },
                { label: 'npm', description: 'Bundled with node' },
              ],
              multiSelect: false,
            },
            {
              question: 'Which checks?',
              header: 'Checks',
              options: [
                { label: 'lint', description: 'Style' },
                { label: 'test', description: 'Behaviour' },
              ],
              multiSelect: true,
            },
          ],
        },
        needs,
      }),
    );
    expect(html).toContain('Which package manager?');
    expect(html).toContain('Which checks?');
    for (const label of ['pnpm', 'npm', 'lint', 'test']) expect(html).toContain(`>${label}<`);
    expect(html.match(/aria-label="其他回答"/g)).toHaveLength(2);
    expect(html).toMatch(/<button[^>]*aria-disabled="true"[^>]*>发送<\/button>/);
    expect(html).toMatch(/<button type="button" class="btn ghost">拒绝<\/button>/);
  });
});

describe('merge blocks', () => {
  it.each([
    [
      'names the conflicting files and asks the session to rebase',
      { reason: 'rebase_conflict', conflicts: ['a.ts', 'b.ts'] },
      '和源分支冲突：a.ts、b.ts',
      expect.stringContaining('a.ts, b.ts'),
    ],
    [
      'sends the failed gate output back to the session',
      { reason: 'gate_failed', gate: { name: 'Unit tests', output: '1 failed' } },
      '门禁「Unit tests」失败',
      expect.stringContaining('1 failed'),
    ],
    [
      'names a dependency folder the gate skipped',
      { reason: 'dependency_folder_skipped' },
      zh('sessions.model.mergeBlock.dependencySkipped'),
      null,
    ],
  ])('%s', (_name, block, text, request) => {
    expect(mergeBlock({ state: 'blocked', ...block } as never)).toEqual({ text, request });
  });
});

const compose = (open: Session, listed: WorkbenchSession) =>
  renderToStaticMarkup(
    createElement(SessionCompose, { session: open, listed, title: 'title of a' }),
  );

describe('ended sessions', () => {
  const closed: Session = {
    id: 'a',
    revision: 3,
    project_id: 'project-a',
    runtime: 'fixture',
    state: 'closed',
    turn_count: 1,
  };

  it('names the end in the composer instead of offering to steer', () => {
    const html = compose(closed, session('a', 'merged'));
    expect(html).toContain(`placeholder="${zh('sessions.model.ended.merged')}"`);
    expect(html).not.toContain(zh('sessions.composer.steer'));
  });
});

describe('changes panel tabs', () => {
  const finding = (id: string, extra: Partial<ReviewFinding> = {}): ReviewFinding => ({
    id,
    review_id: 'review',
    runtime: 'codex',
    round: 1,
    location: 'src/answer.ts:12',
    quote: 'return 1',
    evidence: 'The caller expects two',
    impact: `Returns the wrong answer ${id}`,
    status: 'open',
    blocking: false,
    ...extra,
  });
  const read = <T>(data: T) => ({ data, error: null, reload: () => {} });
  const review = (id: string, findings: ReviewFinding[]): Review => ({
    id,
    revision: 1,
    project_id: 'project-a',
    session_id: 'a',
    round: 1,
    runtimes: ['codex'],
    state: 'completed',
    session_ids: [],
    findings,
  });
  const reviewTab = (findings: ReviewFinding[]) =>
    renderToStaticMarkup(
      createElement(ReviewTab, {
        sessionId: 'a',
        runtime: 'claude',
        reviews: read([review('review', findings)]),
        files: null,
        readOnly: false,
        attached: new Set<string>(),
        onAttach: () => {},
      }),
    );

  it('lets each open finding be attached and leaves resolved ones as they are', () => {
    const html = reviewTab([
      finding('open', { blocking: true }),
      finding('fixed', {
        resolution: { outcome: 'fixed', resolved_at: 1, resolved_by: 'user' },
      }),
      finding('invalid', { status: 'rejected' }),
    ]);
    expect(html).toContain(zh('sessions.panel.review.blocking'));
    expect(html).toContain('src/answer.ts:12');
    expect(html).toContain(zh('sessions.model.finding.fixed'));
    expect(html).not.toContain('Returns the wrong answer invalid');
    expect(html).not.toContain('type="checkbox"');
    expect(html.match(/>附加</g)).toHaveLength(1);
  });

  const checks = (gates: SessionGates, readOnly = false) =>
    renderToStaticMarkup(
      createElement(ChecksTab, {
        gates: read(gates),
        readOnly,
        projectId: null,
        merging: false,
        busy: false,
        attached: new Set<string>(),
        onAttach: () => {},
        onRun: () => {},
        onSettings: () => {},
      }),
    );

  it('lists the newest gate result and folds the output of a failed command', () => {
    const gates: SessionGates = {
      configured: true,
      running: false,
      last: {
        commit: 'abcdef1234567890',
        checked_at: Date.now(),
        results: [
          { name: 'Lint', exit_code: 0, timed_out: false, output_tail: '' },
          { name: 'Unit tests', exit_code: 1, timed_out: false, output_tail: '1 failed' },
        ],
      },
    };
    const html = checks(gates);
    expect(html).toContain('aria-label="通过"');
    expect(html).toContain('aria-label="失败"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('1 failed');
    expect(html).toContain('>重跑</button>');
    expect(checks({ ...gates, running: true })).toMatch(/<button[^>]*disabled=""[^>]*>运行中</);
  });
});
