import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { find, type HookHost, mount as host, named, unmountAll } from './web-hook-host.js';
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
import { draftKey, useDrafts } from '@/data/drafts';
import { useFeedback } from '@/data/feedback';
import { useQueued } from '@/screens/sessions/parts';
import { SessionCompose } from '@/screens/sessions/SessionsScreen';

const listed: WorkbenchSession = {
  id: 'session-a',
  created_at: '2026-01-01T00:00:00.000Z',
  title: 'title of session-a',
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: 'workspace-a',
  workspace_kind: 'linked_worktree',
  state: 'running',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-01-01T00:00:00.000Z',
  changes: null,
  merge: null,
};
const running: Session = {
  id: 'session-a',
  revision: 2,
  project_id: 'project-a',
  runtime: 'claude',
  state: 'running',
  turn_count: 1,
};
const REVIEW = { name: 'review', path: '/skills/review/SKILL.md' };
const inventory = (runtime: string) => ({
  runtime,
  mcp_servers: [],
  plugins: [],
  skills:
    runtime === 'codex'
      ? [
          { id: 'review', enabled: true, ...REVIEW },
          { id: 'refactor', name: 'refactor', enabled: false, path: '/skills/refactor' },
          { id: 'release', name: 'release', enabled: true, path: '/skills/release' },
        ]
      : [
          { id: 'review', name: 'review', enabled: true },
          { id: 'rebase', name: 'rebase', enabled: true },
        ],
  apps: false,
  connectors: [],
  hooks: [],
});
const closing = {
  disabled_mcp_servers: [],
  disabled_plugins: [],
  disabled_skills: ['release'],
  disable_apps: false,
  disable_hooks: false,
};

describe('composer completion', () => {
  let session: Session;
  let row: WorkbenchSession;
  let command: ReturnType<typeof vi.fn>;
  let query: ReturnType<typeof vi.fn>;
  const mount = async () => {
    const h = host(() => SessionCompose({ session, listed: row, title: 'title of session-a' }));
    await h.flush();
    return h;
  };
  const box = (h: HookHost<any>) => find(h.value, (n) => n.type === 'textarea');
  const popup = (h: HookHost<any>) => named(h.value, 'CompletionPopup').props;
  const labels = (h: HookHost<any>) => popup(h).items.map((i: { label: string }) => i.label);
  const press = (h: HookHost<any>, key: string, extra: object = {}) => {
    box(h).props.onKeyDown({
      key,
      shiftKey: false,
      altKey: false,
      nativeEvent: { isComposing: false },
      preventDefault() {},
      ...extra,
    });
    h.render();
  };
  const type = (h: HookHost<any>, value: string) => {
    box(h).props.onChange({ target: { value } });
    h.render();
  };
  const sent = () => command.mock.calls.map(([c]) => [c.type, c.input]);

  beforeEach(() => {
    vi.useFakeTimers();
    session = { ...running, state: 'open' };
    row = listed;
    useQueued.setState({ queued: {} });
    useFeedback.setState({ items: {} });
    useDrafts.setState({ drafts: {} });
    mock.board = {
      board: {
        cursor: 1,
        projects: [{ id: 'project-a', name: 'Project A', extension_overrides: { codex: closing } }],
      },
      events: [],
      status: { state: 'live' },
      resync: 0,
      refresh() {},
    };
    command = vi.fn(async () => ({ ok: true, value: { id: 'session-new' } }));
    query = vi.fn(async (method: string, params: Record<string, string>) =>
      method === 'files.search'
        ? { ok: true, value: ['apps/a.ts', 'apps/b.ts'] }
        : method === 'extensions.inventory'
          ? { ok: true, value: inventory(params.runtime!) }
          : { ok: true, value: [] },
    );
    vi.stubGlobal('window', {
      pantheon: { command, query },
      addEventListener() {},
      removeEventListener() {},
    });
  });
  afterEach(() => {
    unmountAll();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const searches = () => query.mock.calls.filter(([method]) => method === 'files.search');

  it('searches the session worktree for an @ path and puts the picked one on the box without sending', async () => {
    const h = await mount();
    expect(box(h).props['aria-autocomplete']).toBe('list');
    expect(box(h).props['aria-expanded']).toBe(false);
    type(h, '看 @ap');
    vi.advanceTimersByTime(149);
    await h.flush();
    expect(searches()).toEqual([]);
    vi.advanceTimersByTime(1);
    await h.flush();
    expect(searches()).toEqual([
      ['files.search', { project_id: 'project-a', session_id: 'session-a', q: 'ap' }],
    ]);
    expect(labels(h)).toEqual(['apps/a.ts', 'apps/b.ts']);
    expect(box(h).props['aria-expanded']).toBe(true);
    expect(box(h).props['aria-controls']).toBe(popup(h).id);
    press(h, 'ArrowDown');
    expect(popup(h).active).toBe(1);
    expect(box(h).props['aria-activedescendant']).toBe(`${popup(h).id}-1`);
    press(h, 'Enter');
    await h.flush();
    expect(box(h).props.value).toBe('看 ');
    expect(useDrafts.getState().drafts[draftKey('project-a', 'session-a')]?.mentions).toMatchObject(
      [{ kind: 'reference', label: 'apps/b.ts', text: '@apps/b.ts' }],
    );
    expect(command).not.toHaveBeenCalled();
    expect(popup(h).items).toEqual([]);
  });
  it('sends a picked Codex skill with the message and only once', async () => {
    session = { ...session, runtime: 'codex' };
    row = { ...listed, runtime: 'codex' };
    const h = await mount();
    type(h, '/re');
    expect(labels(h)).toEqual(['/review', '$review']);
    press(h, 'ArrowDown');
    press(h, 'Enter');
    expect(box(h).props.value).toBe('$review ');
    expect(command).not.toHaveBeenCalled();
    type(h, '$review the diff');
    press(h, 'Enter');
    await h.flush();
    type(h, 'again');
    press(h, 'Enter');
    await h.flush();
    expect(sent()).toEqual([
      ['session.send', { session_id: 'session-a', input: '$review the diff', skills: [REVIEW] }],
      ['session.send', { session_id: 'session-a', input: 'again' }],
    ]);
  });
});
