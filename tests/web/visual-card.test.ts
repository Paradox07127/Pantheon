import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { Visual } from '@pantheon/domain';
import { find, named, nodes, text, mount, unmountAll } from './web-hook-host.js';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { VisualBoundary, VisualCard } from '@/components/visual/VisualCard';
import { useBoard } from '@/data/board';
import { zh } from './i18n-setup.js';

const visual = (over: Partial<Visual> & Pick<Visual, 'kind' | 'spec'>): Visual =>
  ({
    id: 'visual-1',
    revision: 1,
    project_id: 'project-1',
    session_id: 'session-1',
    title: 'Refund retries',
    created_at: 1,
    updated_at: 1,
    ...over,
  }) as Visual;

const kline = visual({
  kind: 'kline',
  spec: { candles: [{ time: '2026-01-02', open: 1, high: 2, low: 0.5, close: 1.5 }] },
});

// The card hands its frame the pin action; the frame draws the rest.
function card(props: Parameters<typeof VisualCard>[0]) {
  const outer = mount(() => VisualCard(props));
  const frame = named(outer.value, 'VisualFrame');
  const draw = frame.type as (props: unknown) => ReactNode;
  return { outer, inner: mount(() => draw(frame.props)) };
}

// The session that drew the visual, which can take a message now.
const drawer = {
  id: 'session-1',
  project_id: 'project-1',
  title: 'Refund lead',
  state: 'open',
  revision: 3,
};

// The boundary of a card after its renderer threw, with the error card it shows mounted.
function failedCard(boundary: ReactElement<any>, message: string) {
  const broken = new VisualBoundary(boundary.props);
  broken.state = VisualBoundary.getDerivedStateFromError(new Error(message));
  const shown = named(broken.render(), 'VisualError');
  return mount(() => (shown.type as (props: unknown) => ReactNode)(shown.props));
}

const buttons = (tree: ReactNode, label: string) =>
  nodes(tree).filter((n) => n.type === 'button' && text(n) === label);

const command = vi.fn(async (_command: unknown) => ({ ok: true, value: {} }));
beforeEach(() => {
  command.mockClear();
  vi.stubGlobal('window', {
    pantheon: { command },
    addEventListener() {},
    removeEventListener() {},
  });
});
afterEach(() => {
  unmountAll();
  useBoard.setState({ board: null, events: [] });
  vi.unstubAllGlobals();
});

describe('visual card', () => {
  it('shows what a renderer threw in its own card and leaves the next card drawing', () => {
    const [first, second] = [kline, { ...kline, id: 'visual-2' }].map((shown) =>
      named(card({ visual: shown, size: 'M' }).inner.value, 'VisualBoundary'),
    );
    expect(first!.type).toBe(VisualBoundary);
    const shown = failedCard(first!, 'Parse error on line 2:\nExpecting a node').value;
    expect(text(find(shown, (n) => n.type === 'code'))).toBe(
      'Parse error on line 2:\nExpecting a node',
    );
    expect(
      nodes(second!.props.children).some((n) => n.type === named(second, 'KlineChart').type),
    ).toBe(true);
  });

  it('asks the session that drew the visual to fix it with its title, kind and error', async () => {
    useBoard.setState({ board: { sessions: [drawer] } as never });
    const { inner } = card({ visual: kline, size: 'M' });
    const failed = failedCard(named(inner.value, 'VisualBoundary'), 'Bad candle');
    buttons(failed.value, zh('visual.error.fix'))[0]!.props.onClick();
    await failed.flush();
    const sent = command.mock.calls.at(-1)![0] as {
      type: string;
      expected_revision: number;
      input: { session_id: string; input: string };
    };
    expect(sent.type).toBe('session.send');
    expect(sent.expected_revision).toBe(3);
    expect(sent.input.session_id).toBe('session-1');
    expect(sent.input.input).toContain('Refund retries');
    expect(sent.input.input).toContain('kline');
    expect(sent.input.input).toContain('Bad candle');
  });

  it('pins an unpinned visual at its size and unpins a pinned one', async () => {
    const { outer } = card({ visual: kline, size: 'S' });
    find(outer.value, (n) => n.props['aria-label'] === zh('visual.card.pin')).props.onClick();
    await outer.flush();
    expect(command).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'visual.pin', input: { visual_id: 'visual-1', size: 'S' } }),
    );
    const pinned = card({ visual: { ...kline, pin: { size: 'M', position: 0 } }, size: 'M' });
    find(
      pinned.outer.value,
      (n) => n.props['aria-label'] === zh('visual.card.unpin'),
    ).props.onClick();
    await pinned.outer.flush();
    expect(command).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'visual.unpin', input: { visual_id: 'visual-1' } }),
    );
  });
});
