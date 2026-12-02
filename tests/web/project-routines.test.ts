import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectRoutines } from '@pantheon/protocol';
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
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { useId: 'routine-form' }),
);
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
import { runCommand } from '@/data/commands';
import { sendProjectCommand } from '@/data/project-read';
import { RoutineEditor, RoutinesCard } from '@/screens/project/RoutinesCard';
import { zh } from './i18n-setup.js';

type Routine = ProjectRoutines['routines'][number];

const NOW = Date.parse('2026-11-20T12:00:00.000Z');
const MINUTE = 60_000;

const routineOf = (extra: Partial<Routine> = {}): Routine =>
  ({
    id: 'r1',
    name: 'Triage issues',
    prompt: 'Look at the issues assigned to me',
    every_minutes: 30,
    enabled: true,
    next_at: NOW + 30 * MINUTE,
    state: 'active',
    last_run: null,
    ...extra,
  }) as Routine;

const dailyOf = (at: string, extra: Partial<Routine> = {}): Routine => {
  const { every_minutes: _, ...rest } = routineOf(extra) as Routine & { every_minutes: number };
  return { ...rest, at } as Routine;
};

const answer = (routines: Routine[], error: string | null = null) => {
  mock.answers['project.routines'] = { read: { routines }, error };
};

const card = (wanted = true) =>
  mount(() => RoutinesCard({ projectId: 'alpha', wanted }) as ReactElement);

const editor = (
  routine: Routine | null,
  onSaved = () => {},
  extra: { removed?: boolean; onBusy?: (busy: boolean) => void } = {},
) =>
  mount(
    () =>
      RoutineEditor({
        routine,
        save: (input) =>
          sendProjectCommand('project.routine.save', { project_id: 'alpha', routine: input }, null),
        removed: false,
        onBusy: () => {},
        onSaved,
        onCancel: () => {},
        ...extra,
      }) as ReactElement,
  );

const all = (tree: unknown) => nodes(tree as ReactElement);
const button = (tree: unknown, name: string) =>
  all(tree).find((n) => n.type === 'button' && text(n) === name);
const field = (tree: unknown, name: string) =>
  all(tree).find((n) => n.props['aria-label'] === name);
const switchOf = (tree: unknown, name: string) =>
  all(tree)
    .find((n) => n.type === 'label' && text(n) === name)!
    .props.children.find((n: any) => n?.props?.type === 'checkbox');
const save = (tree: unknown) => button(tree, zh('project.routines.save'))!;
const type = (h: { value: unknown; render: () => unknown }, name: string, value: string) => {
  field(h.value, name)!.props.onChange({ target: { value } });
  h.render();
};
const toggle = (h: { value: unknown; render: () => unknown }, name: string, checked: boolean) => {
  switchOf(h.value, name).props.onChange({ target: { checked } });
  h.render();
};
const saved = () => {
  const call = vi.mocked(runCommand).mock.calls.find(([type]) => type === 'project.routine.save');
  return (call?.[1] as { routine: Record<string, unknown> } | undefined)?.routine;
};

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
  vi.mocked(runCommand).mockClear();
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

describe('the row actions', () => {
  it('runs a routine now', async () => {
    answer([routineOf()]);
    const h = card();
    button(h.value, zh('project.routines.run'))!.props.onClick();
    await h.flush();
    expect(runCommand).toHaveBeenCalledWith(
      'project.routine.run',
      { project_id: 'alpha', routine_id: 'r1' },
      null,
    );
  });

  it('asks before it deletes, and deletes only once confirmed', async () => {
    answer([routineOf()]);
    const h = card();
    const ask = all(h.value).find(
      (n) =>
        n.type === 'button' &&
        text(n) === zh('project.routines.remove') &&
        n.props.className.includes('ghost'),
    )!;
    ask.props.onClick();
    h.render();
    expect(runCommand).not.toHaveBeenCalled();
    const confirm = all(h.value).find(
      (n) => n.type === 'button' && n.props.className === 'btn dng',
    )!;
    expect(all(h.value).find((n) => n.props.open === true)).toBeDefined();
    confirm.props.onClick();
    await h.flush();
    expect(runCommand).toHaveBeenCalledWith(
      'project.routine.remove',
      { project_id: 'alpha', routine_id: 'r1' },
      null,
    );
  });
});

describe('the routine form', () => {
  const fill = (h: ReturnType<typeof editor>) => {
    type(h, zh('project.routines.name'), 'Check CI');
    type(h, zh('project.routines.prompt'), 'Look at the failing checks');
  };

  it('sends no precheck once it is switched off', async () => {
    const h = editor(null);
    fill(h);
    toggle(h, zh('project.routines.precheck'), false);
    expect(field(h.value, zh('project.routines.argv'))).toBeUndefined();
    save(h.value).props.onClick();
    await h.flush();
    expect(saved()).toEqual({
      name: 'Check CI',
      prompt: 'Look at the failing checks',
      every_minutes: 30,
      enabled: true,
    });
  });

  it('fills in the routine it edits and saves it under its id', async () => {
    const routine = dailyOf('07:30', {
      enabled: false,
      state: 'paused',
      active_hours: { from: '08:00', to: '20:00' },
      precheck: { argv: ['gh', 'issue', 'list'], timeout_seconds: 30 },
    });
    const onSaved = vi.fn();
    const h = editor(routine, onSaved);
    expect(field(h.value, zh('project.routines.name'))!.props.value).toBe('Triage issues');
    expect(field(h.value, zh('project.routines.prompt'))!.props.value).toBe(routine.prompt);
    expect(field(h.value, zh('project.routines.schedule'))!.props.value).toBe('daily');
    expect(field(h.value, zh('project.routines.time'))!.props.value).toBe('07:30');
    expect(field(h.value, zh('project.routines.from'))!.props.value).toBe('08:00');
    expect(field(h.value, zh('project.routines.to'))!.props.value).toBe('20:00');
    expect(field(h.value, zh('project.routines.argv'))!.props.value).toBe('gh\nissue\nlist');
    expect(field(h.value, zh('project.routines.timeout'))!.props.value).toBe('30');
    type(h, zh('project.routines.name'), 'Triage');
    save(h.value).props.onClick();
    await h.flush();
    expect(saved()).toEqual({
      id: 'r1',
      name: 'Triage',
      prompt: routine.prompt,
      at: '07:30',
      active_hours: { from: '08:00', to: '20:00' },
      enabled: false,
      precheck: { argv: ['gh', 'issue', 'list'], timeout_seconds: 30 },
    });
    expect(onSaved).toHaveBeenCalled();
  });

  it('shows a failed save in the form and keeps it open', async () => {
    vi.mocked(runCommand).mockResolvedValueOnce({
      ok: false,
      error: { code: 'invalid_input', message: 'Project changed' },
    } as never);
    const onSaved = vi.fn();
    const h = editor(null, onSaved);
    fill(h);
    toggle(h, zh('project.routines.precheck'), false);
    save(h.value).props.onClick();
    await h.flush();
    expect(text(all(h.value).find((n) => n.props.role === 'alert'))).toContain('Project changed');
    expect(onSaved).not.toHaveBeenCalled();
  });
});
