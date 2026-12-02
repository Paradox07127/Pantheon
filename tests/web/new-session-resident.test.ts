import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { zh } from './i18n-setup.js';
import { find, HookHost, mount as mountHook, nodes, text, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({
  board: {} as any,
  resident: { read: null, error: null } as {
    read: unknown;
    error: string | null;
    stale?: boolean;
  },
}));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/data/project-resident', () => ({
  useProjectResident: (projectId: string | null) => ({
    loading: false,
    unavailable: false,
    stale: false,
    reload() {},
    ...(projectId ? mock.resident : { read: null, error: null }),
  }),
}));
import { NewSession } from '@/screens/sessions/SessionsScreen';
import { RoutineEditor } from '@/screens/project/RoutinesCard';
import { draftKey, useDrafts } from '@/data/drafts';

const KEY = draftKey('project-a', null);

const lead = {
  id: 'lead',
  created_at: '2026-01-01T00:00:00.000Z',
  title: 'Release lead',
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: 'workspace-lead',
  workspace_kind: 'linked_worktree',
  state: 'idle',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-01-01T00:00:00.000Z',
  changes: null,
  merge: null,
  conductor: true,
} as const;

const residentOf = (session_id: string | null) => ({
  read: {
    instructions: null,
    session_id,
    since: null,
    turns: { pantheon: 0, user: 0 },
    budget: null,
    wakes: [],
  },
  error: null,
});

const triage = {
  name: 'Triage',
  prompt: 'Look at new issues',
  every_minutes: 30,
  enabled: true,
  precheck: { argv: ['gh', 'issue', 'list', '--search', 'updated:>={since}'] },
};
const daily = { name: 'Standup', prompt: 'Sum up yesterday', at: '09:00', enabled: true };

let command: ReturnType<typeof vi.fn>;
async function mount() {
  const h = mountHook(() =>
    NewSession({
      projectId: 'project-a',
      defaults: undefined,
      focus: 0,
      onCreated: () => {},
      recent: [lead],
      onOpen: () => {},
    }),
  );
  await h.flush();
  return h;
}
const labelled = (label: string) => (n: ReactElement<any>) => n.props['aria-label'] === label;
const mainAgent = (h: HookHost<any>) => {
  find(h.value, labelled(zh('sessions.conductor.name'))).props.onClick();
  h.render();
};
const instructions = (h: HookHost<any>) =>
  nodes(h.value).find(labelled(zh('sessions.composer.residentInstructions')));
const write = (h: HookHost<any>, value: string) => {
  instructions(h)!.props.onChange({ target: { value } });
  h.render();
};
const button = (tree: unknown, name: string) =>
  nodes(tree as ReactElement).find((n) => n.type === 'button' && text(n) === name);
const editor = (h: HookHost<any>) => nodes(h.value).find((n) => n.type === RoutineEditor);
const rows = (h: HookHost<any>) => nodes(h.value).filter((n) => n.type === 'li');
async function addRoutine(h: HookHost<any>, routine: object) {
  button(h.value, zh('sessions.composer.residentAddRoutine'))!.props.onClick();
  h.render();
  const form = editor(h)!;
  expect(form.props.routine).toBeNull();
  expect(await form.props.save(routine)).toEqual({ ok: true });
  form.props.onSaved();
  h.render();
}
async function start(h: HookHost<any>, message = 'watch the repo') {
  find(h.value, labelled(zh('sessions.composer.firstMessage'))).props.onChange({
    target: { value: message },
  });
  h.render();
  find(h.value, labelled(zh('sessions.composer.newSession'))).props.onKeyDown({
    key: 'Enter',
    code: 'Enter',
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    nativeEvent: { isComposing: false },
    isDefaultPrevented: () => false,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  });
  await h.flush();
}
const created = () =>
  command.mock.calls.map(([c]) => c as any).find((c) => c.type === 'session.create')?.input;

beforeEach(() => {
  useDrafts.setState({ drafts: {}, answers: {} });
  mock.board = {
    board: { cursor: 1, projects: [{ id: 'project-a', name: 'Pantheon' }] },
    events: [],
    status: { state: 'live' },
    resync: 0,
    refresh() {},
  };
  mock.resident = residentOf(null);
  command = vi.fn(async () => ({ ok: true, value: { id: 'session-new' } }));
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
  vi.stubGlobal('window', {
    pantheon: {
      query: vi.fn(async (method: string) => ({
        ok: false,
        error: { code: 'unknown_route', message: method },
      })),
      command,
    },
    addEventListener() {},
    removeEventListener() {},
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

it('refuses to save an edited routine that another window moved or removed', async () => {
  const h = await mount();
  mainAgent(h);
  await addRoutine(h, triage);
  await addRoutine(h, daily);
  button(rows(h)[1], zh('project.routines.edit'))!.props.onClick();
  h.render();
  const form = editor(h)!;
  const draft = useDrafts.getState().drafts[KEY]!;
  useDrafts.setState({
    drafts: { [KEY]: { ...draft, resident: { ...draft.resident!, routines: [daily] } } },
  });
  expect((await form.props.save({ ...daily, name: 'Morning' })).ok).toBe(false);
  expect(useDrafts.getState().drafts[KEY]?.resident?.routines).toEqual([daily]);
});

it('sends the instructions as written and each routine of the draft', async () => {
  const h = await mount();
  mainAgent(h);
  const written = '  Keep main green.\nAsk before you push.\n';
  write(h, written);
  await addRoutine(h, triage);
  await addRoutine(h, daily);
  await start(h);
  expect(created()).toMatchObject({ purpose: 'conductor' });
  expect(created().resident).toEqual({ instructions: written, routines: [triage, daily] });
});
