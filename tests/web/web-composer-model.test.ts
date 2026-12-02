import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendSummary, RuntimeModel, WorkbenchSession } from '@pantheon/protocol';
import { find, type HookHost, mount, named, text, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
import { type ModelChoice } from '@/screens/sessions/parts';
import { NewSession, SessionCompose } from '@/screens/sessions/SessionsScreen';

function write(h: HookHost<any>, input: string) {
  find(h.value, (n) => n.type === 'textarea').props.onChange({ target: { value: input } });
  h.render();
}

const model = (id: string, extra: Partial<RuntimeModel> = {}): RuntimeModel => ({
  id,
  label: `label of ${id}`,
  permission_modes: ['plan', 'ask', 'auto_edit'],
  efforts: ['low', 'medium', 'high'],
  default_effort: 'medium',
  default: false,
  ...extra,
});

beforeEach(() => {
  mock.board = { board: { cursor: 1 }, events: [], resync: 0, status: { state: 'live' } };
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const backend = (id: string, extra: Partial<BackendSummary> = {}): BackendSummary => ({
  id,
  protocol: 'anthropic',
  base_url: `https://${id}.example.com`,
  models: [],
  runtimes: ['claude'],
  key: { env: `${id.toUpperCase()}_KEY` },
  key_present: true,
  ...extra,
});

describe('composer backends', () => {
  // backend.list is read once across mounts; each test moves the clock past the earlier read.
  let clock = Date.now();
  const reread = () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime((clock += 10 * 60_000));
  };
  let command: ReturnType<typeof vi.fn>;
  const stub = (answers: Record<string, unknown>) => {
    reread();
    command = vi.fn(async () => ({ ok: true, value: { id: 'session-new' } }));
    vi.stubGlobal('window', {
      pantheon: {
        query: vi.fn(async (method: string) =>
          method in answers
            ? { ok: true, value: answers[method] }
            : { ok: false, error: { code: 'unknown_route', message: method } },
        ),
        command,
        chooseFiles: vi.fn(async () => ({ ok: true, value: [] })),
      },
      addEventListener() {},
      removeEventListener() {},
    });
    vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  };
  beforeEach(() => {
    mock.board = {
      board: { cursor: 1, projects: [{ id: 'project-b', name: 'Pantheon' }] },
      events: [],
      status: { state: 'live' },
      resync: 0,
      refresh() {},
    };
  });
  afterEach(() => vi.useRealTimers());
  const sent = () => command.mock.calls.map(([c]: any) => c);

  it('creates a new session on the picked backend and leaves the field out without one', async () => {
    stub({ 'runtime.models': [model('model-a')], 'backend.list': [backend('router')] });
    const created = async (pick: boolean) => {
      const h = mount(() =>
        NewSession({
          projectId: 'project-b',
          defaults: undefined,
          focus: 0,
          onCreated: () => {},
          recent: [],
          onOpen: () => {},
          onClose: () => {},
        }),
      );
      await h.flush();
      const shown = named(h.value, 'ModelMenu').props;
      expect(shown.backends.map((b: BackendSummary) => b.id)).toEqual(['router']);
      expect(shown.value.backend).toBeNull();
      if (pick) {
        shown.onChange({ ...shown.value, backend: 'router' });
        h.render();
      }
      write(h, 'Add the API');
      named(h.value, 'SendButton').props.onPress();
      await h.flush();
      return sent().at(-1).input;
    };
    expect(await created(true)).toMatchObject({
      runtime: 'claude',
      backend: 'router',
    });
    expect(await created(false)).not.toHaveProperty('backend');
  });

  const listed = (extra: Partial<WorkbenchSession> = {}): WorkbenchSession => ({
    id: 'session-b',
    created_at: '2026-01-01T00:00:00.000Z',
    title: 'Backend work',
    runtime: 'claude',
    model: 'model-a',
    effort: 'medium',
    permission_mode: 'ask',
    workspace_id: 'workspace-b',
    workspace_kind: 'linked_worktree',
    state: 'idle',
    waiting: 0,
    reconciling: false,
    stopping: false,
    last_activity_at: '2026-01-01T00:00:00.000Z',
    changes: null,
    merge: null,
    ...extra,
  });
  const composer = async (view: WorkbenchSession) => {
    stub({
      'runtime.models': [model('model-a'), model('model-b')],
      'backend.list': [backend('router', { models: ['router-x'] })],
      'agent.list': [{ id: 'agent-a', revision: 3 }],
    });
    const h = mount(() =>
      SessionCompose({
        session: {
          id: 'session-b',
          revision: 7,
          project_id: 'project-b',
          runtime: 'claude',
          state: 'open',
          turn_count: 1,
        },
        listed: view,
        title: 'Backend work',
      }),
    );
    await h.flush();
    return h;
  };
  const change = async (h: HookHost<any>, next: Partial<ModelChoice>) => {
    const shown = named(h.value, 'ModelMenu').props;
    shown.onChange({ ...shown.value, ...next });
    await h.flush();
    return sent().at(-1);
  };

  it('switches an open session to another backend at its revision', async () => {
    const h = await composer(listed());
    expect(named(h.value, 'ModelMenu').props.value.backend).toBeNull();
    expect(await change(h, { backend: 'router', model: 'router-x', effort: null })).toMatchObject({
      type: 'session.setBackend',
      input: { session_id: 'session-b', backend: 'router', model: 'router-x' },
      expected_revision: 7,
    });
  });
});

describe('new session composer', () => {
  it("shows where the session starts and creates it on the runtime's default model", async () => {
    mock.board = {
      board: { cursor: 1, projects: [{ id: 'project-new', name: 'Pantheon' }] },
      events: [],
      status: { state: 'live' },
      resync: 0,
      refresh() {},
    };
    const values: Record<string, unknown> = {
      'runtime.models': [model('model-a'), model('model-b', { default: true })],
      'project.head': { branch: 'main', sha: 'abcdef1234567', subject: 'Fix the board' },
    };
    const query = vi.fn(async (method: string) =>
      method in values
        ? { ok: true, value: values[method] }
        : { ok: false, error: { code: 'unknown_route', message: method } },
    );
    const command = vi.fn(async () => ({ ok: true, value: { id: 'session-new' } }));
    vi.stubGlobal('window', {
      pantheon: { query, command },
      addEventListener() {},
      removeEventListener() {},
    });
    const onOpen = vi.fn();
    const recent = {
      id: 'session-r',
      created_at: '2026-01-01T00:00:00.000Z',
      title: 'Recent work',
      runtime: 'claude',
      model: null,
      effort: null,
      permission_mode: 'ask',
      workspace_id: 'workspace-r',
      workspace_kind: 'linked_worktree',
      state: 'idle',
      waiting: 0,
      reconciling: false,
      stopping: false,
      last_activity_at: '2026-01-01T00:00:00.000Z',
      changes: null,
      merge: null,
    } as const;
    const h = mount(() =>
      NewSession({
        projectId: 'project-new',
        defaults: undefined,
        focus: 0,
        onCreated: () => {},
        recent: [recent],
        onOpen,
        onClose: () => {},
      }),
    );
    expect(named(h.value, 'ModelMenu').props.value).toEqual({
      runtime: 'claude',
      backend: null,
      model: null,
      effort: null,
    });
    await h.flush();
    const at = (className: string) => text(find(h.value, (n) => n.props.className === className));
    expect(at('cr-pk')).toBe('Pantheon');
    expect(at('cr-head')).toBe('mainabcdef1Fix the board');
    expect(named(h.value, 'ModelMenu').props.value).toEqual({
      runtime: 'claude',
      backend: null,
      model: 'model-b',
      effort: 'medium',
    });
    write(h, 'Add the API');
    named(h.value, 'SendButton').props.onPress();
    await h.flush();
    expect(command).toHaveBeenCalledTimes(1);
    expect((command.mock.calls[0] as any)[0].input).toMatchObject({
      runtime: 'claude',
      model: 'model-b',
      effort: 'medium',
    });
  });
});
