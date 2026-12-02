import { describe, expect, it } from 'vitest';
import type { DaemonEvent } from '@/data/sync';
import {
  ageText,
  failureText,
  needsYouTrigger,
  reasonText,
  touchesNeedsYou,
} from '@/data/needs-you';
import { setLocaleSync } from '@/i18n';
import { zh, zhCatalog, zhf } from './i18n-setup.js';

const NOW = 10_000_000;
const reason = (id: string) => zh(`data.reason.${id}`);

const event = (sequence: number, kind: string): DaemonEvent => ({
  sequence,
  event_id: `event-${sequence}`,
  kind,
  aggregate_id: 'aggregate',
  aggregate_revision: 1,
  project_id: 'project',
  causation_id: 'command',
  created_at: sequence,
  payload: {},
});

describe('refetch trigger', () => {
  it('reacts to approval and reconciling session events', () => {
    expect(touchesNeedsYou('approval.requested')).toBe(true);
    expect(touchesNeedsYou('approval.void')).toBe(true);
    expect(touchesNeedsYou('session.reconciling')).toBe(true);
    expect(touchesNeedsYou('session.resumed')).toBe(true);
    expect(touchesNeedsYou('session.closed')).toBe(true);
    expect(touchesNeedsYou('session.turn.delivery')).toBe(false);
  });

  it.each([
    'workspace.repository_changed',
    'workspace.provisioning',
    'session.gate_checked',
    'project.gate_set',
    'session.gate_run_failed',
    'session.merge_blocked',
    'session.merge_started',
    'session.merged',
    'session.discarded',
    'session.archived',
    'session.unarchived',
    'session.deleted',
    'turn.queued',
    'turn.running',
    'turn.completed',
    'turn.failed',
    'turn.cancelled',
    'session.gate_started',
    'session.resume_failed',
    'session.recovered',
    'project.baseline_failed',
    'project.removed',
    'project.restored',
    'session.merge_stuck',
    'session.discard_failed',
    'session.turn_stalled',
    'workflow.policy_changed',
  ])('refreshes attention after %s', (kind) => {
    expect(touchesNeedsYou(kind)).toBe(true);
  });

  it('is the sequence of the newest relevant event, and 0 without one', () => {
    expect(needsYouTrigger([])).toBe(0);
    expect(needsYouTrigger([event(1, 'session.turn.delivery')])).toBe(0);
    const events = [
      event(1, 'approval.requested'),
      event(2, 'session.reconciling'),
      event(3, 'session.turn.delivery'),
    ];
    expect(needsYouTrigger(events)).toBe(2);
    expect(needsYouTrigger([...events, event(4, 'session.turn.delivery')])).toBe(2);
    expect(needsYouTrigger([...events, event(4, 'approval.approved')])).toBe(4);
  });
});

describe('time text', () => {
  it('shows how long ago an item arrived', () => {
    expect(ageText(NOW - 30_000, NOW)).toBe('刚刚');
    expect(ageText(NOW - 8 * 60_000, NOW)).toBe('8 分钟');
    expect(ageText(NOW - 3 * 3_600_000, NOW)).toBe('3 小时');
    expect(ageText(NOW - 50 * 3_600_000, NOW)).toBe('2 天');
    expect(ageText(NOW - 65 * 24 * 3_600_000, NOW)).toBe('2 个月');
  });

  it.each(['en', 'zh-CN'] as const)(
    'gives minutes, hours, days and months each their own unit and no "ago" in %s',
    (locale) => {
      setLocaleSync(locale, locale === 'en' ? {} : zhCatalog());
      try {
        const texts = [60_000, 3_600_000, 24 * 3_600_000, 30 * 24 * 3_600_000].map((unit) =>
          ageText(NOW - 5 * unit, NOW),
        );
        expect(new Set(texts.map((text) => text.replace('5', ''))).size).toBe(4);
        for (const text of texts) expect(text).not.toMatch(/ago|前/);
      } finally {
        setLocaleSync('zh-CN', zhCatalog());
      }
    },
  );

  it('reads an item exactly a day old in days, not hours', () => {
    expect(ageText(NOW - 24 * 3_600_000, NOW)).toBe(zhf('data.age.days', { count: 1 }));
  });
});

describe('reason text', () => {
  it.each([
    [
      'turns the approval.respond error codes into Chinese reasons',
      {
        approval_not_pending: 'approvalNotPending',
        gate_retry_unavailable: 'gateRetryUnavailable',
        revision_conflict: 'revisionConflict',
        artifact_commit_missing: 'artifactCommitMissing',
        daemon_restart: 'daemonRestart',
        gate_required: 'gateRequired',
      },
    ],
    [
      'turns the runtime, git and protocol error codes into Chinese reasons',
      {
        billing_channel_mismatch: 'billingChannelMismatch',
        account_check_timeout: 'accountCheckTimeout',
        native_session_busy: 'nativeSessionBusy',
        git_required: 'gitRequired',
        protocol_mismatch: 'protocolMismatch',
        not_implemented: 'notImplemented',
      },
    ],
    [
      'turns a usage limit and a stalled turn of a session into Chinese reasons',
      {
        usage_limit_reached: 'usageLimitReached',
        usage_limit: 'usageLimitReached',
        session_turn_stalled: 'sessionTurnStalled',
      },
    ],
  ])('%s', (_, ids) => {
    for (const [code, id] of Object.entries(ids)) expect(reasonText(code), code).toBe(reason(id));
  });

  it.each([
    [
      'adds the daemon message to a failure whose code has no Chinese reason',
      'mystery_code',
      'Run still has missing artifacts',
      'mystery_code：Run still has missing artifacts',
    ],
    [
      'keeps the daemon message after the Chinese reason of a failure',
      'resource_busy',
      'Existing progression must complete before a new goal',
      `${reason('resourceBusy')}（Existing progression must complete before a new goal）`,
    ],
    [
      'asks for another click after a revision conflict, since the board was refreshed',
      'revision_conflict',
      'Supply the current revision',
      `${zh('data.failure.refreshed')}（Supply the current revision）`,
    ],
    [
      'lists each shared file with the other sessions that changed it, not the daemon message',
      'shared_paths',
      'Shared paths: notes.txt (s2: Edit notes). To land anyway, pass the confirmed paths in allow_shared_paths.',
      '别的会话也改了这些文件：notes.txt（Edit notes），app.ts（Edit notes, Fix build）',
      {
        paths: [
          { path: 'notes.txt', sessions: [{ id: 's2', title: 'Edit notes' }] },
          {
            path: 'app.ts',
            sessions: [
              { id: 's2', title: 'Edit notes' },
              { id: 's3', title: 'Fix build' },
            ],
          },
        ],
      },
    ],
  ])('%s', (_, code, message, expected, details?: Record<string, unknown>) => {
    expect(failureText({ code, message, ...(details ? { details } : {}) })).toBe(expected);
  });

  it.each(['en', 'zh-CN'] as const)(
    'words a busy refusal without naming a turn, since merges, gates and Git also hold things, in %s',
    (locale) => {
      setLocaleSync(locale, locale === 'en' ? {} : zhCatalog());
      try {
        expect(reasonText('resource_busy')).not.toMatch(/turn|轮/);
      } finally {
        setLocaleSync('zh-CN', zhCatalog());
      }
    },
  );

  it('explains the landing, session and bridge codes the daemon can return', () => {
    for (const code of [
      'rebase_conflict',
      'committer_unknown',
      'invalid_state',
      'invalid_workspace',
      'daemon_unavailable',
      'command_timeout',
      'dependency_folder_skipped',
      'source_metadata_unsupported',
      'root_in_use',
      'merge_commits',
      'protected_paths',
    ])
      expect(reasonText(code), code).not.toBe(code);
    expect(reasonText('command_timeout')).toBe(reason('commandTimeout'));
  });

  it('keeps an unknown code as it is', () => {
    expect(reasonText('daemon_exploded')).toBe('daemon_exploded');
  });

  it('explains landing reasons, keeping the first line of a git failure', () => {
    expect(['clone_dirty', 'detached_head', 'local_changes'].map(reasonText)).toEqual(
      ['cloneDirty', 'detachedHead', 'localChanges'].map(reason),
    );
    expect(reasonText('git_failed: fatal: not a git repository')).toBe(
      'git 失败：fatal: not a git repository',
    );
  });

  it('writes both test counts of a landing held for changed test counts', () => {
    expect(reasonText('tests_dropped: unit: passed 10→10, skipped 0→1')).toBe(
      '门禁 unit 的测试数和上次落地不同：通过 10→10、跳过 0→1',
    );
  });
});

describe('attention kept by the backend', () => {
  it.each([
    'permission_voided',
    'answer_undelivered',
    'merge_stuck',
    'workspace_reconciling',
    'stop_unconfirmed',
    'rebase_interrupted',
  ])('explains %s in Chinese', (code) => {
    expect(reasonText(code)).not.toBe(code);
  });

  it.each(['approval.delivery_failed', 'approval.delivered'])(
    'refreshes attention after %s',
    (kind) => {
      expect(touchesNeedsYou(kind)).toBe(true);
    },
  );
});
