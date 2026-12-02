import { type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecisionForUser } from '@pantheon/protocol';
import { KeyRound, ScrollText } from '../../apps/web/node_modules/lucide-react';
import { find, mount, nodes, text, unmountAll } from './web-hook-host.js';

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
import { ApprovedForYou } from '@/screens/trace/ApprovedForYou';
import { zh } from './i18n-setup.js';

const AT = new Date(2026, 10, 17, 14, 2).getTime();

const byRule: DecisionForUser = {
  kind: 'prompt_by_rule',
  at: AT - 60_000,
  approval_id: 'approval-rule',
  session_id: 'session-tests',
  rule: 'Bash(pnpm test:*)',
  tool: 'Bash',
  input_summary: 'pnpm test',
};
const deleted: DecisionForUser = {
  kind: 'prompt_by_rule',
  at: AT - 180_000,
  approval_id: 'approval-gone',
  rule: 'Bash(git status)',
};

let decisions: Record<string, DecisionForUser[]>;
let query: ReturnType<typeof vi.fn>;

beforeEach(() => {
  decisions = { alpha: [byRule, deleted], beta: [] };
  query = vi.fn(async (_method: string, params: { project_id: string }) => ({
    ok: true,
    value: { items: decisions[params.project_id] ?? [] },
  }));
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {}, pantheon: { query } });
  mock.board = {
    board: {
      cursor: 1,
      projects: [
        { id: 'alpha', name: 'Alpha' },
        { id: 'beta', name: 'Beta' },
      ],
      sessions: [
        { id: 'session-worker', project_id: 'alpha', title: 'Refund list page' },
        { id: 'session-tests', project_id: 'alpha', title: 'Refund idempotency' },
        { id: 'session-lead', project_id: 'alpha', title: 'Refunds rollout' },
      ],
      session_turns: [],
    },
    events: [],
    status: { state: 'live' },
    resync: 0,
  };
  mock.shell = {
    openSession: vi.fn(),
    openProjectSession: vi.fn(),
    openProject: vi.fn(),
    openProjectApproved: vi.fn(),
  };
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('approved for you', () => {
  const page = async () => {
    const h = mount(() => ApprovedForYou({ projectId: 'alpha', tabs: null }));
    await h.flush();
    return h;
  };
  const table = (tree: unknown) =>
    find(
      tree as ReactElement,
      (n) => n.props.role === 'table' && n.props['aria-label'] === zh('trace.approved.label'),
    );
  const rows = (tree: unknown) =>
    nodes(table(tree)).filter(
      (n) => n.props.role === 'row' && !nodes(n).some((c) => c.props.role === 'columnheader'),
    );
  const rowOf = (tree: unknown, words: string) => rows(tree).find((r) => text(r).includes(words))!;
  const link = (row: ReactElement) => nodes(row).find((n) => n.type === 'button');
  const columns = (tree: unknown) =>
    nodes(table(tree))
      .filter((n) => n.props.role === 'columnheader')
      .map((n) => text(n));
  /** The cell of row under the column named name. */
  const cell = (tree: unknown, row: ReactElement, name: string) =>
    nodes(row).filter((n) => n.props.role === 'cell')[columns(tree).indexOf(name)]!;
  const icons = (node: ReactElement) =>
    nodes(node).filter((n) => n.type === ScrollText || n.type === KeyRound);

  it('lists only a prompt a stored rule answered, with who decided and its rule, and links its session', async () => {
    decisions.alpha = [byRule];
    const h = await page();
    expect(rows(h.value)).toHaveLength(1);
    const row = rowOf(h.value, 'pnpm test');
    expect(text(row)).toContain(zh('trace.approved.by.rule'));
    expect(text(cell(h.value, row, zh('trace.approved.column.rule')))).toBe('Bash(pnpm test:*)');
    expect(icons(cell(h.value, row, zh('trace.approved.column.by'))).map((n) => n.type)).toEqual([
      ScrollText,
    ]);
    expect(text(link(row)!)).toBe('Refund idempotency');
    link(row)!.props.onClick();
    expect(mock.shell.openSession).toHaveBeenCalledWith('session-tests');
  });
});
