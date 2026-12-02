import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionTurn } from '@pantheon/domain';
import type { DaemonEvent } from '@/data/sync';
import { mount, nodes, text as textOf, unmountAll } from './web-hook-host.js';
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
  }),
}));
import {
  buildTranscript,
  foldTurn,
  type RequestItem,
  type ToolItem,
  type TranscriptItem,
  type TurnView,
} from '@/data/transcript';
import { Items, TurnWork } from '@/screens/sessions/parts';
import { ThreadTurn } from '@/screens/sessions/SessionsScreen';

const call = (id: string, extra: Partial<ToolItem> = {}): ToolItem => ({
  kind: 'tool',
  id,
  name: 'Bash',
  input: { command: `run ${id}` },
  ok: true,
  ...extra,
});
const plan = (id: string): ToolItem =>
  call(id, { name: 'mcp__pantheon__request_review', input: { runtimes: ['codex'] } });
const say = (value: string): TranscriptItem => ({ kind: 'text', text: value });
const ask = (id: string, extra: Partial<RequestItem> = {}): RequestItem => ({
  kind: 'request',
  id,
  tool: 'Bash',
  input: {},
  questions: [],
  ...extra,
});
const note: TranscriptItem = {
  kind: 'event',
  event: {
    sequence: 1,
    event_id: 'event-1',
    kind: 'agent.notice',
    aggregate_id: 'session-a',
    aggregate_revision: 1,
    project_id: 'project-a',
    causation_id: 'cause',
    created_at: 1,
    payload: {},
  } as DaemonEvent,
};

describe('folding a finished turn', () => {
  it('keeps the opening text and the conclusion out of the work', () => {
    const items = [say('looking'), call('a'), say('found it'), call('b'), say('done')];
    expect(foldTurn(items)).toEqual({
      head: [items[0]],
      work: [items[1], items[2], items[3]],
      kept: [],
      tail: [items[4]],
    });
  });

  it('keeps plan calls and waiting requests visible and folds answered requests and events', () => {
    const answered = ask('r1', { outcome: 'approve' });
    const waiting = ask('r2');
    const items = [call('a'), plan('p'), answered, waiting, note];
    expect(foldTurn(items)).toEqual({
      head: [],
      work: [items[0], answered, note],
      kept: [items[1], waiting],
      tail: [],
    });
  });
});

const view = (items: TranscriptItem[], extra: Partial<TurnView> = {}): TurnView => ({
  ...buildTranscript(
    [
      {
        id: 'turn-a',
        project_id: 'project-a',
        session_id: 'session-a',
        revision: 1,
        input: 'Tighten the release notes',
        kind: 'send',
        delivery: 'delivered',
        state: 'completed',
      } satisfies SessionTurn,
    ],
    [],
  ).turns[0]!,
  started_at: 1_000,
  ended_at: 4_400,
  end: { state: 'completed', error: null },
  items,
  ...extra,
});

describe('the work row', () => {
  beforeEach(() => {
    mock.board = {
      board: { sessions: [], session_turns: [], projects: [], workspaces: [], cursor: 1 },
      events: [],
      status: { state: 'live' },
      resync: 0,
      refresh() {},
    };
    mock.shell = {};
  });
  afterEach(() => {
    unmountAll();
  });

  const thread = (v: TurnView) =>
    mount(() =>
      ThreadTurn({
        view: v,
        folders: [],
        status: { kind: 'ended', tool: null, since: null },
        fresh: new Set(),
        request: () => null,
        listed: null,
      }),
    );
  const shown = (tree: unknown) =>
    nodes(tree as any)
      .filter((n) => n.type === TurnWork || (n.type === Items && n.props.items.length > 0))
      .map((n) => (n.type === TurnWork ? 'work' : n.props.items));

  it('shows the opening text, the work row, the kept items and the conclusion of a finished turn', () => {
    const items = [say('looking'), call('a'), plan('p'), call('b'), say('done')];
    const h = thread(view(items));
    expect(shown(h.value)).toEqual([
      [items[0]],
      'work',
      [items[1], items[3]],
      [items[2]],
      [items[4]],
    ]);
  });

  const row = (v: TurnView, work: TranscriptItem[]) =>
    mount(() =>
      TurnWork({ work, end: v.end, started_at: v.started_at, ended_at: v.ended_at, children: 'x' }),
    );
  const trigger = (tree: unknown) =>
    nodes(tree as any).find((n) => typeof n.props['aria-label'] === 'string')!;

  it('says how long the turn worked and what it did, folded by default', () => {
    const work = [call('a'), call('b')];
    const h = row(view(work), work);
    const root = nodes(h.value)[0]!;
    expect(root.props.open ?? root.props.defaultOpen ?? false).toBe(false);
    expect(trigger(h.value).props['aria-label']).toBe('工作了 3.4 秒，运行 2 条命令，成功');
    expect(textOf(trigger(h.value))).toContain('工作了 3.4 秒');
  });
});
