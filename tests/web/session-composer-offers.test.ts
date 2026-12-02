import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@pantheon/domain';
import type { RuntimeModel, WorkbenchSession } from '@pantheon/protocol';
import { zh } from './i18n-setup.js';
import { find, type HookHost, mount, named, nodes, text, unmountAll } from './web-hook-host.js';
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
import { useDrafts } from '@/data/drafts';
import { useFeedback } from '@/data/feedback';
import { useQueued } from '@/screens/sessions/parts';
import { SessionCompose } from '@/screens/sessions/SessionsScreen';

const model = (id: string): RuntimeModel => ({
  id,
  label: `label of ${id}`,
  permission_modes: ['plan', 'ask', 'auto_edit'],
  efforts: ['low', 'medium', 'high'],
  default_effort: 'medium',
  default: false,
});
const row = (id: string, extra: Partial<WorkbenchSession> = {}): WorkbenchSession => ({
  id,
  created_at: '2026-11-03T00:00:00.000Z',
  title: `title of ${id}`,
  runtime: 'claude',
  model: 'claude-a',
  effort: 'medium',
  permission_mode: 'ask',
  workspace_id: `workspace-${id}`,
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
const inventory = (runtime: string) => ({
  runtime,
  mcp_servers: [],
  plugins: [],
  skills:
    runtime === 'codex'
      ? [{ id: 'codex-lint', name: 'lint', enabled: true, path: '/codex/skills/lint' }]
      : [
          { id: 'claude-tidy', name: 'tidy', enabled: true },
          { id: 'claude-trace', name: 'trace', enabled: true },
        ],
  apps: false,
  connectors: [],
  hooks: [],
});

let command: ReturnType<typeof vi.fn>;
let project = 0;
let session: Session;
let listed: WorkbenchSession;

beforeEach(() => {
  useDrafts.setState({ drafts: {}, answers: {} });
  useQueued.setState({ queued: {}, failures: {} });
  useFeedback.setState({ items: {} });
  mock.board = {
    board: { cursor: 1, projects: [], sessions: [], session_turns: [] },
    events: [],
    status: { state: 'live' },
    resync: 0,
    refresh() {},
  };
  mock.shell = { openSession: vi.fn(), openSettings() {} };
  command = vi.fn(async () => ({ ok: true, value: {} }));
  const answers: Record<string, unknown> = {
    'runtime.status': ['claude', 'codex'].map((runtime) => ({
      runtime,
      enabled: true,
      installed: true,
      auth: { state: 'logged_in' },
    })),
    'backend.list': [],
  };
  vi.stubGlobal('window', {
    pantheon: {
      command,
      chooseFiles: vi.fn(async () => ({ ok: true, value: [] })),
      query: vi.fn(async (method: string, params: { runtime?: string }) =>
        method === 'runtime.models'
          ? { ok: true, value: [model(`${params.runtime}-a`), model(`${params.runtime}-b`)] }
          : method === 'extensions.inventory'
            ? { ok: true, value: inventory(params.runtime!) }
            : method in answers
              ? { ok: true, value: answers[method] }
              : { ok: false, error: { code: 'unknown_route', message: method } },
      ),
    },
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  // Each test reads the runtime models and skills of a project of its own.
  const projectId = `project-offers-${++project}`;
  session = {
    id: 'session-a',
    revision: 3,
    project_id: projectId,
    runtime: 'claude',
    state: 'open',
    turn_count: 1,
  };
  listed = row('session-a');
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const compose = async (sessions: readonly WorkbenchSession[] = []) => {
  const h = mount(() => SessionCompose({ session, listed, title: 'Offers', sessions }));
  await h.flush();
  return h;
};
const alerts = (h: HookHost<any>) =>
  nodes(h.value)
    .filter((n) => n.props.role === 'alert')
    .map((n) => text(n));

describe('an archived session', () => {
  it('says it is archived above a disabled box, and restore sends unarchive', async () => {
    session = { ...session, archived_at: '2026-11-03T00:00:00.000Z' };
    listed = row('session-a', { archived_at: '2026-11-03T00:00:00.000Z' });
    const h = await compose();
    expect(find(h.value, (n) => n.type === 'textarea').props).toMatchObject({
      disabled: true,
      placeholder: zh('data.transcript.busy.archived'),
    });
    expect(text(h.value)).toContain(zh('sessions.compose.archived'));
    find(
      h.value,
      (n) => n.type === 'button' && text(n) === zh('sessions.compose.unarchive'),
    ).props.onClick();
    await h.flush();
    expect(command).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session.unarchive',
        input: { session_id: 'session-a' },
        expected_revision: 3,
      }),
    );
  });
});

describe('the error under the composer', () => {
  it('shows the failure of a send made after a backend change failed', async () => {
    command.mockImplementation(async (c: { type: string }) =>
      c.type === 'session.setModel'
        ? { ok: false, error: { code: 'invalid_state', message: 'model refused' } }
        : c.type === 'session.send'
          ? { ok: false, error: { code: 'invalid_state', message: 'send refused' } }
          : { ok: true, value: {} },
    );
    const h = await compose();
    const shown = named(h.value, 'ModelMenu').props;
    shown.onChange({ ...shown.value, model: 'claude-b' });
    await h.flush();
    expect(alerts(h).join(' ')).toContain('model refused');
    const box = find(h.value, (n) => n.type === 'textarea');
    box.props.onChange({ target: { value: 'try again', selectionStart: 9 } });
    h.render();
    named(h.value, 'SendButton').props.onPress();
    await h.flush();
    expect(alerts(h).join(' ')).toContain('send refused');
    expect(alerts(h).join(' ')).not.toContain('model refused');
  });
});
