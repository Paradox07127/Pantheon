import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { SessionSearchHit, SessionSearchResult } from '@pantheon/protocol';
import { HookHost, find, named, nodes, text } from './web-hook-host.js';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { useId: 'palette' }),
);
import { CommandPalette } from '@/components/CommandPalette';
import { useShell } from '@/store';

type Props = Parameters<typeof CommandPalette>[0];

const message = (over: Partial<SessionSearchHit> = {}): SessionSearchHit =>
  ({
    session_id: 's1',
    project_id: 'p1',
    title: 'Refund fix',
    archived: false,
    at: '2026-11-01T00:00:00.000Z',
    excerpt: 'the gate fails',
    match: { start: 4, length: 4 },
    kind: 'message',
    turn_id: 't1',
    speaker: 'user',
    ...over,
  }) as SessionSearchHit;

const result = (hits: SessionSearchHit[], indexing_complete = true): SessionSearchResult => ({
  hits,
  indexing_complete,
});

function bridge(answer: (text: string) => Promise<SessionSearchResult> | SessionSearchResult) {
  return {
    query: vi.fn(async (_name: string, input: { text: string }) => ({
      ok: true,
      value: await answer(input.text),
    })),
  };
}

function mount(pantheon: ReturnType<typeof bridge>, props: Partial<Props> = {}) {
  vi.useFakeTimers();
  vi.stubGlobal('window', { pantheon });
  vi.stubGlobal('document', { getElementById: () => null, activeElement: null });
  const given: Props = { open: true, onOpenChange() {}, items: [], ...props };
  const h = new HookHost(() => {
    const tree = CommandPalette(given);
    const body = named(tree, 'PaletteBody');
    return { tree, body: (body.type as (props: unknown) => ReactNode)(body.props) };
  });
  h.render();
  const input = () => find(h.value.body, (n) => n.type === 'input');
  const type = (value: string) => {
    input().props.onChange({ target: { value } });
    h.render();
  };
  const key = (k: string) => {
    input().props.onKeyDown({ key: k, nativeEvent: { isComposing: false }, preventDefault() {} });
    h.render();
  };
  const search = async (value: string) => {
    type(value);
    vi.advanceTimersByTime(150);
    await h.flush();
  };
  const all = () => nodes(h.value.body);
  const options = () => all().filter((n) => n.props.role === 'option');
  const has = (words: string) => all().some((n) => text(n) === words);
  return { h, type, key, search, all, options, has };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('palette message search', () => {
  it('opens the session of the chosen match and closes', async () => {
    const openProjectSession = vi.fn();
    const keep = useShell.getState().openProjectSession;
    useShell.setState({ openProjectSession });
    try {
      const onOpenChange = vi.fn();
      const pantheon = bridge(() => result([message({ project_id: 'p2', session_id: 's9' })]));
      const p = mount(pantheon, { onOpenChange });
      await p.search('gate');
      p.key('Enter');
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(openProjectSession).toHaveBeenCalledWith('p2', 's9');
    } finally {
      useShell.setState({ openProjectSession: keep });
    }
  });
});
