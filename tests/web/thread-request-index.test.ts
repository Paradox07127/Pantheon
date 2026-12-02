import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { mount, nodes, text, unmountAll } from './web-hook-host.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
import { RequestIndex } from '@/screens/sessions/SessionsScreen';
import { timelineNodes, type TimelineNode } from '@/screens/sessions/thread-model';

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const at = (hour: number, minute: number) => new Date(2026, 10, 12, hour, minute).getTime();

/** Every element of the tree, with the elements a trigger renders in place of itself. */
const all = (tree: unknown): ReactElement<any>[] =>
  nodes(tree as ReactElement).flatMap((n) => [n, ...(n.props.render ? all(n.props.render) : [])]);
const marks = (tree: unknown) =>
  all(tree).filter((n) => n.type === 'button' && n.props.className === 'ss-tlm');
function index(shown: TimelineNode[], scroller: unknown = { current: null }, slim = false) {
  // The thread's own listeners; the tests here call the marks' clicks.
  const thread = (scroller as { current: object | null }).current;
  if (thread) Object.assign(thread, { addEventListener() {}, removeEventListener() {} });
  return mount(() => RequestIndex({ nodes: shown, scroller: scroller as any, slim })).value;
}

describe('session timeline', () => {
  it("draws a turn's key point with its own mark and scrolls to that turn on a click", () => {
    const target = { scrollIntoView: vi.fn(), getBoundingClientRect: () => ({ top: 300 }) };
    const querySelector = vi.fn((selector: string) =>
      selector === '[data-turn="turn-2"]' ? target : null,
    );
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    const tree = index(
      timelineNodes({
        sessionId: 'lead-a',
        turns: [{ id: 'turn-2', at: at(10, 20), summary: '修好登录后的跳转' }],
        waits: [{ id: 'approval-1', at: at(10, 25), turn: null, question: false }],
      }),
      {
        current: { querySelector, clientHeight: 600, getBoundingClientRect: () => ({ top: 100 }) },
      },
    );
    const [mark] = marks(tree);
    expect(text(mark!)).toBe('修好登录后的跳转');
    const [glyph] = all(tree).filter((n) => n.props.className === 'ss-tlg');
    expect(glyph!.props['data-kind']).toBe('turn');
    expect(glyph!.props.children).toBeTruthy();
    mark!.props.onClick();
    expect(querySelector).toHaveBeenLastCalledWith('[data-turn="turn-2"]');
    expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' });
  });
});
