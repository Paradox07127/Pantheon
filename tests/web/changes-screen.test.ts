import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChangeRow, WorkbenchSession } from '@pantheon/protocol';
import { mount, nodes, text, unmountAll } from './web-hook-host.js';

const mock = vi.hoisted(() => ({ board: {} as any, shell: {} as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector(mock.shell), {
    getState: () => mock.shell,
    setState: (patch: object) => Object.assign(mock.shell, patch),
  }),
  resolveTheme: () => 'light',
}));
vi.mock('@/data/commands', () => ({
  runCommand: vi.fn(async () => ({ ok: true, value: null })),
}));
import { runCommand } from '@/data/commands';
import { ChangeDetails, ChangeInspector, ChangesScreen } from '@/screens/changes/ChangesScreen';
import { zh } from './i18n-setup.js';

const row = (over: Partial<ChangeRow> & { id: string; title: string }): ChangeRow => ({
  kind: over.id.startsWith('landing:') ? 'branch' : 'session',
  status: 'running',
  gate: { state: 'none' },
  updated_at: '2026-11-20T10:00:00.000Z',
  ...over,
});

let changes: ChangeRow[];
let query: ReturnType<typeof vi.fn>;
let answers: Record<string, unknown>;

beforeEach(() => {
  changes = [];
  answers = {};
  query = vi.fn(async (method: string) =>
    method === 'project.changes'
      ? { ok: true, value: { changes } }
      : method in answers
        ? { ok: true, value: answers[method] }
        : { ok: false, error: { code: 'not_found', message: method } },
  );
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {}, pantheon: { query } });
  mock.board = {
    board: {
      cursor: 1,
      projects: [{ id: 'alpha', name: 'Alpha' }],
      sessions: [],
      workspaces: [],
      session_turns: [],
    },
    events: [],
    status: { state: 'live' },
    resync: 0,
  };
  mock.shell = { openSession: vi.fn() };
  vi.mocked(runCommand).mockClear();
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const sessions = [
  { id: 'refund-list', changes: { files: 3, additions: 184, deletions: 22 } },
] as unknown as WorkbenchSession[];

async function screen() {
  const h = mount(() => ChangesScreen({ projectId: 'alpha', sessions }));
  await h.flush();
  return h;
}
const grid = (tree: unknown) =>
  nodes(tree as ReactElement).find(
    (n) => n.props.role === 'grid' && n.props['aria-label'] === zh('app.screenName.changes'),
  );
const rows = (tree: unknown) =>
  nodes(grid(tree)).filter(
    (n) => n.props.role === 'row' && !nodes(n).some((c) => c.props.role === 'columnheader'),
  );
/** Presses a plain key on the list and renders what it changed. */

describe('changes screen', () => {
  beforeEach(() => {
    changes = [
      row({
        id: 'session:old',
        title: 'Webhook signature',
        status: 'needs_you',
        updated_at: '2026-11-18T10:00:00.000Z',
      }),
      row({
        id: 'session:refund-list',
        title: 'Refund list page',
        status: 'ready',
        branch: 'pt/refund-list',
        ahead: 3,
        updated_at: '2026-11-20T12:00:00.000Z',
      }),
      row({
        id: 'landing:docs',
        title: 'docs/refund-api',
        status: 'merged',
        updated_at: '2026-11-19T10:00:00.000Z',
      }),
      row({
        id: 'session:report',
        title: 'Reconcile report',
        status: 'merged',
        updated_at: '2026-11-17T10:00:00.000Z',
      }),
    ];
  });

  it('reads the project changes and lists them newest first, with the diff size of a session row', async () => {
    const h = await screen();
    expect(query).toHaveBeenCalledWith('project.changes', { project_id: 'alpha' });
    const listed = rows(h.value);
    expect(listed.map((r) => text(r))).toEqual([
      expect.stringContaining('Refund list page'),
      expect.stringContaining('docs/refund-api'),
      expect.stringContaining('Webhook signature'),
      expect.stringContaining('Reconcile report'),
    ]);
    expect(text(listed[0]!)).toContain('+184 −22');
    expect(text(listed[0]!)).toContain('pt/refund-list');
    expect(text(listed[0]!)).toContain('↑3');
    expect(text(listed[1]!)).not.toMatch(/\+\d/);
  });
});
describe('change inspector', () => {
  // The host draws one component, so the details are drawn beside the inspector in the same host.
  const inspector = async (target: ChangeRow) => {
    const h = mount(() => {
      const drawn = ChangeInspector({ row: target, onClose() {} });
      const details = nodes(drawn).find((n) => n.type === ChangeDetails)!;
      return [drawn, ChangeDetails(details.props)];
    });
    await h.flush();
    return h;
  };
  const button = (tree: unknown, name: string) =>
    nodes(tree as ReactElement).find((n) => n.type === 'button' && text(n) === name);

  it('cancels a queued branch landing by its landing id', async () => {
    const h = await inspector(
      row({ id: 'landing:land-7', title: 'docs/refund-api', status: 'running', landing: 'queued' }),
    );
    const cancel = button(h.value, zh('changes.inspector.cancelLanding'))!;
    cancel.props.onClick();
    await h.flush();
    expect(runCommand).toHaveBeenCalledWith(
      'project.landing.cancel',
      { landing_id: 'land-7' },
      null,
    );
  });
});
