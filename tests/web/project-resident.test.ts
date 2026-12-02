import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectResident, WorkbenchSession } from '@pantheon/protocol';
import { mount, nodes, text, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({
  board: {} as any,
  queries: [] as {
    method: string;
    kinds?: ReadonlySet<string>;
    valid?: (value: unknown) => boolean;
  }[],
  answers: {} as Record<string, { read: unknown; error: string | null }>,
  reload: () => {},
}));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/board', async (actual) => ({
  ...(await actual<object>()),
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/data/commands', async (actual) => ({
  ...(await actual<object>()),
  runCommand: vi.fn(async () => ({ ok: true, value: {} })),
}));
vi.mock('@/data/project-read', async (actual) => ({
  ...(await actual<object>()),
  useProjectQuery: (
    method: string,
    _projectId: string | null,
    valid: (value: unknown) => boolean,
    _extra: unknown,
    options?: { kinds?: ReadonlySet<string> },
  ) => {
    mock.queries.push({ method, kinds: options?.kinds, valid });
    const answer = mock.answers[method] ?? { read: null, error: null };
    return { ...answer, loading: false, unavailable: false, stale: false, reload: mock.reload };
  },
}));
vi.mock('@/data/project-plan', () => ({
  useProjectPlan: () => ({ read: null, error: null, loading: false, reload() {} }),
}));
vi.mock('@/data/projects-summary', () => ({
  useProjectsSummary: () => ({ data: [], loading: false, error: null }),
}));
vi.mock('@/data/project-overlap', () => ({
  useProjectOverlap: () => ({ read: null, error: null, reload() {} }),
}));
import { runCommand } from '@/data/commands';
import { ResidentCard } from '@/screens/project/ResidentCard';
import { useShell } from '@/store';
import { zh, zhf } from './i18n-setup.js';

const listed = (id: string, extra: Partial<WorkbenchSession> = {}): WorkbenchSession => ({
  id,
  created_at: '2026-11-20T09:00:00.000Z',
  title: `title of ${id}`,
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: `workspace-${id}`,
  workspace_kind: 'linked_worktree',
  state: 'idle',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-11-20T10:00:00.000Z',
  changes: null,
  merge: null,
  ...extra,
});

const NOW = Date.parse('2026-11-20T12:00:00.000Z');

const residentOf = (extra: Partial<ProjectResident> = {}): ProjectResident => ({
  session_id: 'lead',
  instructions: null,
  since: NOW - 3 * 3_600_000,
  turns: { pantheon: 4, user: 9 },
  budget: { used_input_tokens: 12_000, input_tokens: 200_000 },
  wakes: [],
  ...extra,
});

const NONE: ProjectResident = {
  session_id: null,
  instructions: null,
  since: null,
  turns: { pantheon: 0, user: 0 },
  budget: null,
  wakes: [],
};

const lead = listed('lead', { conductor: true });

const card = (
  read: ProjectResident | null,
  state: { error?: string | null; reload?: () => void; wanted?: boolean } = {},
) =>
  mount(
    () =>
      ResidentCard({
        projectId: 'alpha',
        wanted: state.wanted ?? true,
        main: lead,
        sessions: [lead],
        resident: {
          read,
          error: state.error ?? null,
          loading: false,
          reload: state.reload ?? (() => {}),
        },
      }) as ReactElement,
  );

const button = (tree: unknown, name: string) =>
  nodes(tree as ReactElement).find((n) => n.type === 'button' && text(n) === name);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  mock.board = {
    board: { cursor: 1, projects: [], sessions: [], workspaces: [], session_turns: [] },
    events: [],
    reads: {},
    status: { state: 'live' },
    resync: 0,
  };
  mock.queries = [];
  mock.answers = {};
  mock.reload = () => {};
  useShell.setState({ screen: 'project', sessionId: null });
  vi.mocked(runCommand).mockClear();
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

describe('making the main agent resident', () => {
  it('offers the main agent and sends its id', async () => {
    const h = card(NONE);
    expect(text(h.value)).toContain(zh('project.resident.none'));
    const set = button(h.value, zhf('project.resident.set', { title: 'title of lead' }))!;
    set.props.onClick();
    await h.flush();
    expect(runCommand).toHaveBeenCalledWith(
      'project.resident.set',
      { project_id: 'alpha', session_id: 'lead' },
      null,
    );
  });

  it('stops the resident with a null session', async () => {
    const h = card(residentOf());
    button(h.value, zh('project.resident.unset'))!.props.onClick();
    await h.flush();
    expect(runCommand).toHaveBeenCalledWith(
      'project.resident.set',
      { project_id: 'alpha', session_id: null },
      null,
    );
  });
});

describe('the resident card', () => {
  it('shows the two turn counts and the budget in use', () => {
    const shown = text(card(residentOf()).value);
    expect(shown).toContain(`${zh('project.resident.pantheonTurns')}4`);
    expect(shown).toContain(`${zh('project.resident.userTurns')}9`);
    expect(shown).toContain(
      `${zh('project.resident.budget')}${zhf('project.resident.budgetUse', { used: '12k', limit: '200k' })}`,
    );
  });
});
