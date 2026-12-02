import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@pantheon/domain';
import type { RuntimeModel, WorkbenchSession } from '@pantheon/protocol';
import { type HookHost, mount, named, nodes, text, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any, shell: {} as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector?: any) => (selector ? selector(mock.shell) : mock.shell), {
    getState: () => mock.shell,
  }),
}));
import { draftKey, useDrafts } from '@/data/drafts';
import { t } from '@/i18n';
import { sessionBranch } from '@/screens/sessions/inspector-model';
import { SessionCompose } from '@/screens/sessions/SessionsScreen';

let answers: Record<string, unknown>;
let bridge: Record<string, ReturnType<typeof vi.fn>>;
let commandResult: unknown;

beforeEach(() => {
  answers = {};
  commandResult = { ok: true, value: { id: 'session-new' } };
  mock.board = {
    board: {
      sessions: [],
      session_turns: [],
      projects: [],
      workspaces: [{ id: 'workspace-a', path: '/work/a', source: '/src/a' }],
      cursor: 1,
    },
    events: [],
    status: { state: 'live' },
    resync: 0,
    refresh() {},
  };
  mock.shell = { openSession: vi.fn(), renameSession() {} };
  bridge = {
    command: vi.fn(async () => commandResult),
    query: vi.fn(async (method: string, params: Record<string, string>) => {
      const answer = answers[method];
      if (answer === undefined)
        return { ok: false, error: { code: 'unknown_route', message: method } };
      return { ok: true, value: typeof answer === 'function' ? answer(params) : answer };
    }),
    chooseFiles: vi.fn(async () => ({ ok: true, value: [] })),
  };
  vi.stubGlobal('window', {
    pantheon: bridge,
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal('navigator', { userAgent: 'Macintosh', clipboard: { writeText: vi.fn() } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const listed = (extra: Partial<WorkbenchSession> = {}): WorkbenchSession => ({
  id: 'session-a',
  created_at: '2026-11-03T00:00:00.000Z',
  title: 'Signature check',
  runtime: 'claude',
  model: 'claude-a',
  effort: 'medium',
  permission_mode: 'ask',
  workspace_id: 'workspace-a',
  workspace_kind: 'linked_worktree',
  state: 'idle',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-11-03T00:00:00.000Z',
  changes: null,
  merge: null,
  ...extra,
});
const session = (projectId = 'project-a'): Session => ({
  id: 'session-a',
  revision: 7,
  project_id: projectId,
  runtime: 'claude',
  state: 'open',
  turn_count: 1,
  workspace_id: 'workspace-a',
});

describe('session branch chip', () => {
  it("names the session's own branch with what it is ahead and behind", () => {
    expect(sessionBranch(listed({ branch: 'feature/sign', ahead: 3 }), 'main')).toEqual({
      name: 'feature/sign',
      ahead: 3,
      behind: 0,
    });
    expect(sessionBranch(listed({ branch: 'feature/sign', ahead: 0, behind: 2 }), 'main')).toEqual({
      name: 'feature/sign',
      ahead: 0,
      behind: 2,
    });
  });
});

describe('switching a session to another runtime', () => {
  const model = (id: string): RuntimeModel => ({
    id,
    label: `label of ${id}`,
    permission_modes: ['plan', 'ask', 'auto_edit'],
    efforts: ['low', 'medium', 'high'],
    default_effort: 'medium',
    default: false,
  });
  let project = 0;
  async function composer(extra: Partial<WorkbenchSession> = {}) {
    answers['runtime.status'] = ['claude', 'codex'].map((runtime) => ({
      runtime,
      enabled: true,
      installed: true,
      auth: { state: 'logged_in' },
    }));
    answers['runtime.models'] = (params: { runtime: string }) => [model(`${params.runtime}-a`)];
    answers['backend.list'] = [];
    // The runtime models are read once per project; a new project reads them again.
    const projectId = `project-switch-${++project}`;
    const h = mount(() =>
      SessionCompose({
        session: session(projectId),
        listed: listed(extra),
        title: 'Signature check',
      }),
    );
    await h.flush();
    useDrafts.getState().update(draftKey(projectId, 'session-a'), () => ({
      text: 'carry on',
      attachments: [{ id: 'attachment-1', name: 'trace.txt', mime: 'text/plain' }],
    }));
    h.render();
    return h;
  }
  const menu = (h: HookHost<any>) => named(h.value, 'ModelMenu').props;
  const hint = (h: HookHost<any>) =>
    nodes(h.value).find((n) => n.props?.className === 'cp-fork') ?? null;
  const pick = async (h: HookHost<any>) => {
    menu(h).onChange({ runtime: 'codex', backend: null, model: 'codex-a', effort: 'high' });
    await h.flush();
  };
  const send = async (h: HookHost<any>) => {
    named(h.value, 'SendButton').props.onPress();
    await h.flush();
  };
  const sent = () => bridge.command!.mock.calls.map(([c]: any) => c);

  it("offers the other runtimes' models and warns before the next message forks", async () => {
    const h = await composer();
    expect(menu(h).runtimes).toEqual(['claude', 'codex']);
    expect(hint(h)).toBeNull();
    await pick(h);
    expect(sent()).toEqual([]);
    expect(menu(h).value).toMatchObject({ runtime: 'codex', model: 'codex-a' });
    expect(text(hint(h))).toContain(
      t(
        {
          id: 'sessions.compose.handoff',
          defaultMessage: 'Switching to {runtime} opens a new session with only a text handoff',
        },
        { runtime: 'Codex' },
      ),
    );
    await send(h);
    expect(sent()).toHaveLength(1);
    // A fork opens a new session, so it names no revision; the source's would be refused.
    expect(sent()[0]).toMatchObject({ type: 'session.fork', expected_revision: null });
    expect(sent()[0].input).toEqual({
      session_id: 'session-a',
      runtime: 'codex',
      model: 'codex-a',
      effort: 'high',
      input: 'carry on',
      attachments: ['attachment-1'],
    });
    expect(mock.shell.openSession).toHaveBeenCalledWith('session-new');
  });
});
