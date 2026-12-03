import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NeedsYouItem } from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { reasonText } from '@/lib/daemon-text';
import { find, mount, named, nodes, text, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({ board: {} as any, shell: {} as any, plan: null as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector(mock.shell), {
    getState: () => mock.shell,
  }),
  resolveTheme: () => 'light',
}));
vi.mock('@/data/commands', () => ({
  runCommand: vi.fn(async () => ({ ok: true, value: null })),
}));
vi.mock('@/data/project-plan', () => ({
  useProjectPlan: () => ({ read: mock.plan, error: null, loading: false, reload() {} }),
}));
import { NeedsPopover, SessionsPopover } from '@/components/NeedsPopover';
import { GateMark } from '@/components/SessionStateIcon';
import { runCommand } from '@/data/commands';
import { zh } from './i18n-setup.js';

const NOW = Date.now();
const MINUTE = 60_000;

const item = (over: Partial<NeedsYouItem>): NeedsYouItem => ({
  source: { table: 'approvals', id: 'approval-1', revision: 3 },
  kind: 'permission',
  project_id: 'alpha',
  status: 'pending',
  created_at: NOW - 5 * MINUTE,
  reason: 'permission_requested',
  decision: 'permission',
  actions: [{ command: 'approval.respond', allowed: true }],
  ...over,
});

const request = item({ session_id: 'session-login' });
const failed = item({
  source: { table: 'sessions', id: 'session-gone', revision: 1 },
  kind: 'session.failed',
  project_id: 'beta',
  created_at: NOW - 30 * MINUTE,
  reason: 'session_failed',
  actions: [],
});
const undelivered = item({
  source: { table: 'approvals', id: 'approval-2', revision: 1 },
  status: 'undelivered',
  created_at: NOW - 40 * MINUTE,
  reason: 'answer_undelivered',
  actions: [],
});

const trigger = createElement('button', { type: 'button' }, 'count');
const root = (tree: unknown) => find(tree as never, (n) => !!n.props.onOpenChange);
const groups = (tree: unknown) => nodes(tree as never).filter((n) => n.props.role === 'group');
const button = (tree: unknown, label: string) =>
  find(tree as never, (n) => n.type === 'button' && text(n).startsWith(label));

beforeEach(() => {
  mock.board = {
    board: {
      projects: [
        { id: 'alpha', name: 'Alpha' },
        { id: 'beta', name: 'Beta' },
      ],
      sessions: [{ id: 'session-login', project_id: 'alpha', title: 'Fix login' }],
      session_turns: [],
    },
    events: [],
    resync: 0,
  };
  mock.shell = {
    openProjectDelivery: vi.fn(),
    openProjectSession: vi.fn(),
    openProject: vi.fn(),
    openSettings: vi.fn(),
  };
  vi.mocked(runCommand).mockClear();
  // The open list reads what was approved today.
  vi.stubGlobal('window', {
    addEventListener() {},
    removeEventListener() {},
    pantheon: { query: vi.fn(async () => ({ ok: true, value: { items: [] } })) },
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('needs-you list', () => {
  const open = () => {
    const h = mount(() => NeedsPopover({ items: [request, failed, undelivered], trigger }));
    root(h.value).props.onOpenChange(true);
    h.render();
    return h;
  };

  it('groups the items by project, the project and the item that waited longest first', () => {
    const h = open();
    expect(groups(h.value).map((g) => g.props['aria-label'])).toEqual(['Alpha', 'Beta']);
    const alpha = text(groups(h.value)[0]);
    expect(alpha.startsWith('Alpha2')).toBe(true);
    expect(alpha.indexOf(reasonText('answer_undelivered'))).toBeLessThan(
      alpha.indexOf('Fix login'),
    );
    expect(text(groups(h.value)[1])).toContain(reasonText('session_failed'));
  });

  it('answers a permission request from its row and offers no answer elsewhere', async () => {
    const h = open();
    const allows = nodes(h.value).filter(
      (n) => n.type === 'button' && text(n) === zh('projects.needs.allow'),
    );
    expect(allows).toHaveLength(1);
    // Deny is the request's secondary action, in its row menu.
    expect(
      find(
        h.value,
        (n) => n.type !== 'button' && !!n.props.onClick && text(n) === zh('projects.needs.deny'),
      ),
    ).toBeTruthy();
    await allows[0]!.props.onClick();
    expect(runCommand).toHaveBeenCalledWith(
      'approval.respond',
      { approval_id: 'approval-1', decision: 'approve' },
      3,
    );
  });
});

describe('a settings change the main agent proposes', () => {
  const respond = (decision: 'approve' | 'reject', allowed = true) => ({
    command: 'setting.proposal.respond',
    allowed,
    decision,
    ...(allowed ? {} : { disabled_reason: 'permission_denied' }),
  });
  const proposal = (over: Partial<NeedsYouItem> = {}) =>
    item({
      source: { table: 'setting_change_proposals', id: 'proposal-1', revision: 2 },
      kind: 'setting.proposed',
      session_id: 'session-login',
      reason: 'setting_proposed',
      decision: 'other',
      primary: 'setting.proposal.respond',
      actions: [respond('approve'), respond('reject')],
      setting: {
        command: 'project.gate.set',
        root: '/repo/app',
        before: {
          commands: [{ name: 'test', argv: ['pnpm', 'test'], timeout_ms: 60000 }],
          protected_paths: [],
        },
        after: {
          commands: [
            { name: 'test', argv: ['pnpm', 'test'], timeout_ms: 60000 },
            { name: 'lint', argv: ['pnpm', 'lint'] },
          ],
          protected_paths: ['keep/**'],
        },
        reason: 'Lint failures only show up in review',
      },
      ...over,
    });
  const show = (proposed: NeedsYouItem) => {
    const h = mount(() => NeedsPopover({ items: [proposed], trigger }));
    root(h.value).props.onOpenChange(true);
    h.render();
    return h;
  };
  const approve = (tree: unknown) =>
    find(
      tree as never,
      (n) => n.type === 'button' && text(n) === zh('board.needs.actions.approveSetting'),
    );
  const reject = (tree: unknown) =>
    find(
      tree as never,
      (n) =>
        n.type !== 'button' &&
        !!n.props.onClick &&
        text(n) === zh('board.needs.actions.rejectSetting'),
    );

  it.each([
    ['approves', 'approve', approve],
    ['rejects', 'reject', reject],
  ] as const)(
    '%s the change from its row at the proposal revision',
    async (_name, decision, press) => {
      const h = show(proposal());
      await press(h.value).props.onClick();
      expect(runCommand).toHaveBeenCalledWith(
        'setting.proposal.respond',
        { proposal_id: 'proposal-1', decision },
        2,
      );
    },
  );
});

describe('a milestone waiting for the user to accept it', () => {
  const waiting = item({
    source: { table: 'project_plans', id: 'plan-alpha', revision: 7 },
    kind: 'milestone_accept',
    reason: 'milestone_accept',
    decision: 'other',
    primary: 'project.plan.milestone.accept',
    actions: [{ command: 'project.plan.milestone.accept', allowed: true }],
    milestone: { id: 'audit', title: 'Audit log' },
  });

  const landedText = () => {
    const h = mount(() => NeedsPopover({ items: [waiting], trigger }));
    root(h.value).props.onOpenChange(true);
    h.render();
    const landed = named(h.value, 'MilestoneLanded');
    return text(mount(() => (landed.type as (props: unknown) => ReactNode)(landed.props)).value);
  };

  it('adds the check count when the milestone carries checks', () => {
    mock.plan = {
      plan: {
        milestones: [
          { id: 'audit', title: 'Audit log', state: 'waiting_you', check: { passed: 3, total: 3 } },
        ],
        items: [{ id: 'a', milestone: 'audit', stage: 'landed' }],
      },
      unplanned: [],
    };
    expect(landedText()).toBe('1 / 1 已落地验收命令 3 / 3');
  });

  it('shows its flag, title and landed count, and accepts it at the plan revision', async () => {
    mock.plan = {
      plan: {
        milestones: [{ id: 'audit', title: 'Audit log', state: 'waiting_you' }],
        items: [
          { id: 'a', milestone: 'audit', stage: 'landed' },
          { id: 'b', milestone: 'audit', stage: 'landed' },
          { id: 'c', milestone: 'audit', stage: 'dropped', dropped: true },
          { id: 'd', milestone: 'rollout', stage: 'plan' },
        ],
      },
      unplanned: [],
    };
    const h = mount(() => NeedsPopover({ items: [waiting], trigger }));
    root(h.value).props.onOpenChange(true);
    h.render();
    const row = text(groups(h.value)[0]);
    expect(row).toContain('Audit log');
    expect(row).toContain(zh('data.reason.milestoneAccept'));
    expect(
      find(
        h.value,
        (n) =>
          n.props.role === 'img' && n.props['aria-label'] === zh('data.reason.milestoneAccept'),
      ),
    ).toBeTruthy();
    const landed = named(h.value, 'MilestoneLanded');
    expect(
      text(mount(() => (landed.type as (props: unknown) => ReactNode)(landed.props)).value),
    ).toBe('2 / 2 已落地');
    await button(h.value, zh('board.needs.actions.acceptMilestone')).props.onClick();
    expect(runCommand).toHaveBeenCalledWith(
      'project.plan.milestone.accept',
      { project_id: 'alpha', milestone_id: 'audit' },
      7,
    );
  });
});

describe('running and ready lists', () => {
  const session = (over: Partial<WorkbenchSession>) =>
    ({
      id: 'session',
      title: 'Session',
      runtime: 'claude',
      state: 'idle',
      reconciling: false,
      changes: null,
      last_activity_at: new Date(NOW - 10 * MINUTE).toISOString(),
      ...over,
    }) as WorkbenchSession;

  let query: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    query = vi.fn(async () => ({
      ok: true,
      value: [
        session({ id: 'run', title: 'Run tests', state: 'running' }),
        session({ id: 'queued', title: 'Wait in line', last_turn: { id: 't', state: 'queued' } }),
        session({ id: 'rest', title: 'Resting' }),
        session({
          id: 'ready',
          title: 'Ship it',
          state: 'ready',
          changes: { files: 2, additions: 12, deletions: 3 },
          gate: { state: 'passed', passed: 4, failed: 0, running: 0 },
        }),
      ],
    }));
    vi.stubGlobal('window', {
      addEventListener() {},
      removeEventListener() {},
      pantheon: { query },
    });
  });

  const open = async (show: 'running' | 'ready') => {
    const h = mount(() => SessionsPopover({ show, projectIds: ['alpha'], trigger }));
    await h.flush();
    expect(query).not.toHaveBeenCalled();
    root(h.value).props.onOpenChange(true);
    h.render();
    await h.flush();
    expect(query).toHaveBeenCalledWith('session.list', { project_id: 'alpha' });
    return h;
  };

  it('lists the ready sessions with their diff and gate, and reviews one', async () => {
    const h = await open('ready');
    const listed = text(groups(h.value)[0]);
    expect(listed).toContain('Ship it');
    expect(listed).toContain('+12 −3');
    expect(listed).not.toContain('Run tests');
    expect(find(h.value, (n) => n.type === GateMark).props.gate.state).toBe('passed');
    button(h.value, zh('projects.ready.review')).props.onClick();
    expect(mock.shell.openProjectSession).toHaveBeenCalledWith('alpha', 'ready');
  });
});
