import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { Session } from '@pantheon/domain';
import type { ChangeRow, WorkbenchSession } from '@pantheon/protocol';

const mock = vi.hoisted(() => ({
  board: {} as any,
  changes: [] as unknown[],
  asked: 0,
  loading: false,
  error: null as string | null,
  stale: false,
  places: {} as Record<string, unknown>,
}));
vi.mock('@/data/project-defaults', async (actual) => ({
  ...(await actual<object>()),
  useProjectDefaults: () => ({ data: null, loading: false, error: null, reload() {} }),
  useLastProjectDefaults: () => null,
}));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
    subscribe: () => () => {},
  }),
}));
vi.mock('@/data/project-read', async (actual) => ({
  ...(await actual<object>()),
  useProjectQuery: (method: string) => {
    if (method === 'project.changes') mock.asked++;
    const changes = method === 'project.changes';
    return {
      read: changes && !mock.loading ? { changes: mock.changes } : null,
      error: changes ? mock.error : null,
      unavailable: false,
      loading: changes && mock.loading,
      stale: changes && mock.stale,
      reload() {},
    };
  },
}));
// The thread and its composer stand in as one marker.
vi.mock('@/screens/sessions/Thread', async (actual) => {
  const { createElement } = await import('react');
  return {
    ...(await actual<object>()),
    Thread: () => createElement('div', { 'data-thread': '' }),
  };
});

// The docked app stands in as one marker.
vi.mock('@/screens/sessions/AppPanels', async (actual) => {
  const { createElement } = await import('react');
  return {
    ...(await actual<object>()),
    AppDock: () => createElement('div', { 'data-app-dock': '' }),
  };
});

import { act, createElement } from 'react';
import { SessionsScreen } from '@/screens/sessions/SessionsScreen';
import { useShell } from '@/store';
import { FakeDocument, FakeElement, type FakeNode } from './web-fake-dom.js';
import { zh, zhf } from './i18n-setup.js';

class WideElement extends FakeElement {
  clientWidth = 1440;
  focus() {
    doc.activeElement = this as never;
  }
}

const doc = new FakeDocument(WideElement);
const win = {
  document: doc,
  HTMLIFrameElement: class {},
  innerWidth: 1440,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  addEventListener() {},
  removeEventListener() {},
};
doc.defaultView = win;
const container = doc.createElement('div');
doc.body.appendChild(container);
let root: { render: (node: ReactNode) => void; unmount: () => void };

function all(node: FakeNode, test: (n: FakeNode) => boolean): FakeElement[] {
  return [
    ...(test(node) ? [node as FakeElement] : []),
    ...node.childNodes.flatMap((c) => all(c, test)),
  ];
}
const runMap = () =>
  all(
    container,
    (n) =>
      n instanceof FakeElement &&
      n.nodeName === 'SECTION' &&
      n.getAttribute('aria-label') === zh('sessions.runMap.title'),
  )[0];
const buttons = (node: FakeNode) => all(node, (n) => n.nodeName === 'BUTTON');

const listedOf = (id: string, title: string, extra: Partial<WorkbenchSession> = {}) =>
  ({
    id,
    created_at: '2026-11-03T00:00:00.000Z',
    title,
    runtime: 'claude',
    model: 'claude-opus-4',
    effort: null,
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
  }) as WorkbenchSession;
const sessionOf = (id: string, extra: Partial<Session> = {}): Session => ({
  id,
  revision: 1,
  project_id: 'project-a',
  runtime: 'claude',
  state: 'open',
  turn_count: 1,
  workspace_id: `workspace-${id}`,
  ...extra,
});

const lead = listedOf('lead', 'Refund rework', { conductor: true, state: 'running' });
const solo = listedOf('solo', 'Lone lead', { conductor: true });
const plain = listedOf('plain', 'Plain work', { branch: 'pt/plain' });
const idempotency = listedOf('kid-a', 'Idempotent refunds', {
  spawned_by: { session_id: 'lead' },
  state: 'running',
  branch: 'pt/refund-idempotency',
  ahead: 3,
  gate: { state: 'passed', passed: 2, failed: 0, running: 0 },
});
const signature = listedOf('kid-b', 'Webhook signature', {
  spawned_by: { session_id: 'lead' },
  state: 'waiting',
  waiting: 1,
  branch: 'pt/webhook-signature',
  ahead: 5,
  gate: { state: 'failed', passed: 1, failed: 1, running: 0 },
});
// Spawned by another main agent, so not in the lead's map.
const elsewhere = listedOf('kid-c', 'Other lead work', {
  spawned_by: { session_id: 'solo-x' },
  branch: 'pt/elsewhere',
});
const ledger = listedOf('ledger', 'Ledger cleanup', { conductor: true });
const archived = listedOf('kid-d', 'Archived spike', {
  spawned_by: { session_id: 'ledger' },
  archived_at: '2026-11-03T01:00:00.000Z',
});
const starting = listedOf('kid-e', 'Starting probe', {
  spawned_by: { session_id: 'ledger' },
  state: 'starting',
});
const quiet = listedOf('kid-f', 'Quiet runtime', { spawned_by: { session_id: 'ledger' } });
const fresh = listedOf('kid-g', 'Fresh review', {
  spawned_by: { session_id: 'ledger' },
  gate: { state: 'passed', passed: 2, failed: 0, running: 0 },
});
const listed = [
  lead,
  solo,
  plain,
  idempotency,
  signature,
  elsewhere,
  ledger,
  archived,
  starting,
  quiet,
  fresh,
];

const change = (id: string, extra: Partial<ChangeRow>): ChangeRow => ({
  id: `session:${id}`,
  kind: 'session',
  title: id,
  status: 'running',
  gate: { state: 'none' },
  updated_at: '2026-11-03T00:00:00.000Z',
  ...extra,
});

// The main area is the window's width; a new width mounts the screen again to measure it.
async function show(sessionId: string, width = 1440) {
  win.innerWidth = width;
  await act(() => {
    useShell.setState({ sessionId });
    root.render(
      createElement(SessionsScreen, {
        key: width,
        projectId: 'project-a',
        needs: { items: [], loading: false, error: null, reload() {} } as any,
        list: { data: listed, loading: false, error: null, reload() {} } as any,
      }),
    );
  });
}

beforeAll(async () => {
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) =>
      key.startsWith('pantheon.inspector.')
        ? JSON.stringify(
            mock.places[key.slice('pantheon.inspector.'.length)] ?? { overview: false },
          )
        : null,
    setItem() {},
    removeItem() {},
  });
  mock.board = {
    board: {
      projects: [{ id: 'project-a', name: 'a', roots: [] }],
      sessions: [
        sessionOf('lead', { conductor: true }),
        sessionOf('solo', { conductor: true }),
        sessionOf('plain'),
        sessionOf('kid-a', {
          turn_count: 4,
          usage: { input_tokens: 300_000, output_tokens: 12_000 } as Session['usage'],
        }),
        sessionOf('kid-b', {
          turn_count: 2,
          usage: { input_tokens: 200_000, output_tokens: 8_000 } as Session['usage'],
        }),
        sessionOf('kid-c', { turn_count: 9 }),
        sessionOf('ledger', { conductor: true }),
        sessionOf('kid-d', {
          usage: { input_tokens: 90_000, output_tokens: 0 } as Session['usage'],
        }),
        sessionOf('kid-e'),
        sessionOf('kid-f', {
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            tokens_unreported: true,
          } as Session['usage'],
        }),
        sessionOf('kid-g', {
          usage: { input_tokens: 38_000, output_tokens: 2_000 } as Session['usage'],
        }),
      ],
      session_turns: [],
      workspaces: [],
    },
    events: [],
    status: { state: 'offline' },
    resync: 0,
    changed: 0,
    reads: {},
  };
  mock.changes = [
    change('kid-a', {}),
    change('kid-b', {
      review: {
        id: 'review-b',
        state: 'completed',
        verdicts: [{ runtime: 'codex', verdict: 'fail' }],
        blocking_open: 1,
      },
    }),
    change('kid-g', {
      review: { id: 'review-g', state: 'completed', verdicts: [], blocking_open: 0 },
    }),
  ];
  const { createRoot } = await import('react-dom/client');
  root = createRoot(container as never);
});

beforeEach(() => {
  mock.asked = 0;
  mock.loading = false;
  mock.error = null;
  mock.stale = false;
  mock.places = {};
  doc.activeElement = null;
});

afterAll(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('lists the sessions a main agent spawned with their branch, gate, review and the counts', async () => {
  await show('lead');
  const map = runMap()!;
  expect(map).toBeDefined();
  const rows = buttons(map);
  expect(rows.map((row) => row.textContent)).toEqual([
    expect.stringContaining('Idempotent refunds'),
    expect.stringContaining('Webhook signature'),
  ]);
  const [first, second] = rows.map((row) => row.textContent);
  expect(first).toContain('pt/refund-idempotency');
  expect(first).toContain(zhf('sessions.runMap.ahead', { count: 3 }));
  expect(first).toContain(zh('sessions.runMap.gatePassed'));
  expect(first).toContain('312k');
  expect(second).toContain('pt/webhook-signature');
  expect(second).toContain(zh('sessions.runMap.gateFailed'));
  expect(second).toContain(zhf('sessions.runMap.reviewBlocking', { count: 1 }));
  const head = map.textContent;
  expect(head).toContain(zhf('sessions.runMap.sessions', { count: 2 }));
  expect(head).toContain(`${zh('sessions.runMap.running')}1`);
  expect(head).toContain(`${zh('sessions.runMap.waiting')}1`);
  expect(head).toContain('520k');
  expect(head).toContain(zhf('sessions.runMap.turns', { count: 6 }));
  expect(head).not.toContain('Other lead work');
});

it('opens the spawned session a row is clicked on', async () => {
  await show('lead');
  const row = buttons(runMap()!).find((b) => b.textContent.includes('Webhook signature'))!;
  const key = Object.keys(row).find((k) => k.startsWith('__reactProps'))!;
  await act(() => (row as any)[key].onClick());
  expect(useShell.getState().sessionId).toBe('kid-b');
});
