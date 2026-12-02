import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
import { ActivityList } from '@/screens/trace/ActivityList';
import type { TraceEvent } from '@/screens/trace/model';
import { find, mount, nodes, text, unmountAll, type HookHost } from './web-hook-host.js';
import { zh } from './i18n-setup.js';

const NOW = new Date(2026, 2, 8, 14, 20).getTime();
const at = (day: number, hour: number) => new Date(2026, 2, day, hour).getTime();

const event = (id: string, time: number, extra: Partial<TraceEvent> = {}): TraceEvent => ({
  id,
  at: time,
  sessionId: 'session-a',
  kind: 'session',
  what: 'opened',
  detail: null,
  ...extra,
});

afterEach(unmountAll);

function list(rows: TraceEvent[], onOpen = vi.fn()) {
  return mount(() =>
    ActivityList({
      rows,
      error: null,
      onRetry() {},
      titleOf: (id) => `title of ${id}`,
      now: NOW,
      onOpen,
    }),
  );
}

const sections = (h: HookHost<ReactElement>) =>
  nodes(h.value).filter((n) => n.props.className === 'trc-day');
const rowsOf = (section: ReactElement<any>) =>
  nodes(section).filter((n) => n.props.className === 'trc-ev');
const press = (h: HookHost<ReactElement>, node: ReactElement<any>) => {
  node.props.onClick();
  h.render();
};

describe('the activity list', () => {
  it('groups activity by day with today open and the earlier days folded', () => {
    const h = list([
      event('c', at(8, 9)),
      event('b', at(7, 20)),
      event('a', at(5, 10), { kind: 'merge', what: 'merged', detail: 'abcdef1' }),
    ]);
    expect(sections(h).map((s) => s.props['aria-label'])).toEqual([
      zh('lib.time.today'),
      zh('lib.time.yesterday'),
      '3月5日',
    ]);
    expect(sections(h).map((s) => rowsOf(s).length)).toEqual([1, 0, 0]);
    expect(text(find(sections(h)[1]!, (n) => n.props.className === 'trc-dn'))).toBe('1 条');

    press(
      h,
      find(sections(h)[1]!, (n) => n.props['aria-expanded'] === false),
    );
    expect(sections(h).map((s) => rowsOf(s).length)).toEqual([1, 1, 0]);
    press(
      h,
      find(sections(h)[0]!, (n) => n.props['aria-expanded'] === true),
    );
    expect(sections(h).map((s) => rowsOf(s).length)).toEqual([0, 1, 0]);
  });

  it("opens a row's session", () => {
    const onOpen = vi.fn();
    const h = list([event('a', at(8, 9), { sessionId: 'session-b' })], onOpen);
    press(h, rowsOf(sections(h)[0]!)[0]!);
    expect(onOpen).toHaveBeenCalledWith('session-b');
  });
});
