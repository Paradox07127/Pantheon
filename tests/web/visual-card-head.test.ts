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
import { VisualCard } from '@/components/visual/VisualCard';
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
    updated_at: new Date(2026, 0, 2, 11, 20).getTime(),
    ...over,
  }) as Visual;

// The card hands its frame the pin action and the header facts; the frame draws the rest.
function card(props: Parameters<typeof VisualCard>[0]) {
  const outer = mount(() => VisualCard(props));
  const frame = named(outer.value, 'VisualFrame');
  const draw = frame.type as (props: unknown) => ReactNode;
  return mount(() => draw(frame.props)).value;
}

const head = (tree: ReactNode) => find(tree, (n) => n.props.className === 'vis-h');

beforeEach(() => {
  vi.stubGlobal('window', {
    pantheon: { command: vi.fn() },
    addEventListener() {},
    removeEventListener() {},
  });
  useBoard.setState({
    board: {
      projects: [{ id: 'project-1', name: 'Shop' }],
      sessions: [{ id: 'session-1', project_id: 'project-1', title: 'Refund lead', state: 'open' }],
    } as never,
  });
});
afterEach(() => {
  unmountAll();
  useBoard.setState({ board: null });
  vi.unstubAllGlobals();
});

describe('visual card header', () => {
  it('counts the nodes and edges of a graph', () => {
    const graph = visual({
      kind: 'graph',
      spec: {
        nodes: [
          { id: 'a', label: 'a' },
          { id: 'b', label: 'b' },
        ],
        edges: [{ from: 'a', to: 'b' }],
      },
    });
    const shown = text(head(card({ visual: graph, size: 'M' })));
    expect(shown).toContain('2 个节点');
    expect(shown).toContain('1 条边');
  });

  it('asks under the header before the page reaches the network, and lets the user deny it', () => {
    const page = visual({ kind: 'html', spec: { html: '<p>hi</p>' } });
    const outer = mount(() => VisualCard({ visual: page, size: 'M' }));
    const frame = named(outer.value, 'VisualFrame');
    const inner = mount(() => (frame.type as (props: unknown) => ReactNode)(frame.props));
    named(inner.value, 'SandboxFrame').props.onBlocked('https://api.example.com/rates');
    inner.render();
    const section = find(inner.value, (n) => n.type === 'section');
    const order = [section.props.children]
      .flat()
      .map((n: ReactElement<any> | false) => n && n.props.className);
    expect(order.slice(0, 3)).toEqual(['vis-h', 'vis-ask', 'vis-body']);
    const ask = find(inner.value, (n) => n.props.className === 'vis-ask');
    expect(text(find(ask, (n) => n.type === 'code'))).toBe('api.example.com');
    const buttons = nodes(ask).filter((n) => n.type === 'button');
    expect(buttons.map((b) => [text(b), b.props.className])).toEqual([
      [zh('visual.sandbox.allowOnce'), 'btn sm pri'],
      [zh('visual.sandbox.deny'), 'btn sm'],
    ]);
    buttons[1]!.props.onClick();
    inner.render();
    expect(nodes(inner.value).filter((n) => n.props.className === 'vis-ask')).toEqual([]);
  });
});
