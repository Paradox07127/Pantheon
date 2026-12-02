import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { find, nodes, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any, opened: [] as string[] }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: { getState: () => ({ openSession: (id: string) => mock.opened.push(id) }) },
}));
import { orchestrationLabel } from '@/data/tool-calls';
import { type ToolItem } from '@/data/transcript';
import { OrchestrationRow } from '@/screens/sessions/orchestration';
import { Items } from '@/screens/sessions/parts';
import { zh } from './i18n-setup.js';

beforeEach(() => {
  mock.board = {
    board: { cursor: 1, sessions: [] },
    events: [],
    status: { state: 'live' },
    resync: 0,
  };
});
afterEach(() => {
  unmountAll();
});

const action = (name: string) => zh(`data.toolCalls.action.${name}`);

const call = (id: string, name = 'Bash', input: unknown = {}, extra: Partial<ToolItem> = {}) =>
  ({ kind: 'tool', id, name, input, ...extra }) as ToolItem;

describe('orchestration labels', () => {
  it('reads the arguments Codex wraps in its MCP call input', () => {
    expect(
      orchestrationLabel('pantheon.request_review', {
        server: 'pantheon',
        tool: 'request_review',
        arguments: { session_id: 's-3', runtimes: ['claude'] },
      }),
    ).toEqual({ title: action('requestReview'), detail: 'claude' });
  });
});

describe('orchestration rows in the thread', () => {
  it('draws an orchestration call with its own row', () => {
    const review = call('b', 'request_review', { runtimes: ['codex'] }, { ok: true });
    const shown = Items({
      items: [call('a'), review],
      verbose: false,
      ended: true,
      folders: [],
      sessionId: 's-1',
    });
    const row = find(shown, (n) => n.type === OrchestrationRow);
    expect(row.props).toMatchObject({ item: review, state: 'ok' });
    expect(nodes(shown).filter((n) => (n.type as any)?.name === 'ToolCall')).toHaveLength(1);
  });
});
