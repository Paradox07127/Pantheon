import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { HookHost, find, nodes, text } from './web-hook-host.js';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);

const lw = vi.hoisted(() => {
  const made: { type: string; options: any; setData: ReturnType<typeof vi.fn> }[] = [];
  const chart = {
    addSeries: vi.fn((type: string, options: unknown) => {
      const series = { type, options, setData: vi.fn() };
      made.push(series);
      return { ...series, priceScale: () => ({ applyOptions: vi.fn() }) };
    }),
    subscribeCrosshairMove: vi.fn(),
    timeScale: () => ({ fitContent: vi.fn() }),
    remove: vi.fn(),
  };
  const lib = {
    createChart: vi.fn((_box: unknown, _options: any) => chart),
    CandlestickSeries: 'candles',
    HistogramSeries: 'histogram',
    LineSeries: 'line',
    ColorType: { Solid: 'solid' },
    CrosshairMode: { Normal: 0 },
  };
  return { made, chart, lib };
});
vi.mock(
  '../../apps/web/node_modules/lightweight-charts/dist/lightweight-charts.production.mjs',
  () => lw.lib,
);
vi.mock(
  '../../apps/web/node_modules/lightweight-charts/dist/lightweight-charts.development.mjs',
  () => lw.lib,
);

const vg = vi.hoisted(() => {
  const finalize = vi.fn();
  return {
    finalize,
    embed: vi.fn(async (_box: unknown, _spec: any, _options: any) => ({ finalize })),
    interpreter: { name: 'interpreter' },
  };
});
vi.mock('../../apps/web/node_modules/vega-embed/build/embed.js', () => ({ default: vg.embed }));
vi.mock('../../apps/web/node_modules/vega-interpreter/build/vega-interpreter.js', () => ({
  expressionInterpreter: vg.interpreter,
}));

const mm = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(async (_id: string, _source: string) => ({ svg: '<svg data-drawn="yes"></svg>' })),
}));
vi.mock('../../apps/web/node_modules/mermaid/dist/mermaid.core.mjs', () => ({ default: mm }));

const xy = vi.hoisted(() => ({
  ReactFlow: function ReactFlow() {
    return null;
  },
  MiniMap: function MiniMap() {
    return null;
  },
  Background: function Background() {
    return null;
  },
  Handle: function Handle() {
    return null;
  },
  BackgroundVariant: { Dots: 'dots' },
  Position: { Left: 'left', Right: 'right', Top: 'top', Bottom: 'bottom' },
}));
vi.mock('../../apps/web/node_modules/@xyflow/react/dist/esm/index.mjs', () => xy);
vi.mock('../../apps/web/node_modules/@xyflow/react/dist/esm/index.js', () => xy);

import { GraphDiagram } from '@/components/visual/GraphDiagram';
import { KlineChart } from '@/components/visual/KlineChart';
import { MermaidDiagram } from '@/components/visual/MermaidDiagram';
import { SandboxFrame } from '@/components/visual/SandboxFrame';
import { TableVisual, type TableSpec } from '@/components/visual/TableVisual';
import { VegaChart } from '@/components/visual/VegaChart';

// ELK's layout code binds the globals it finds when the first ELK is made, so that happens before
// a test stubs window.
new (await import('../../apps/web/node_modules/elkjs/lib/elk.bundled.js')).default();

const ownWindow = { name: 'frame' };
const listeners: Record<string, (event: any) => void> = {};
const hosts: HookHost<any>[] = [];

// Gives every ref in the tree an element before the effects run. Specs stay the same object
// across renders, since a renderer draws again for a new spec.
function mount<T>(body: () => T) {
  const h = new HookHost(body, (tree) => {
    for (const node of nodes(tree as ReactNode))
      if (node.props.ref && typeof node.props.ref === 'object')
        node.props.ref.current ??= { contentWindow: ownWindow };
  });
  hosts.push(h);
  h.render();
  return h;
}

// Nothing is laid out here, so a test gives the measured box its size before the draw reads it.
function sized(h: HookHost<any>, width: number, height: number) {
  const box = find(h.value, (n) => n.props.ref?.current).props.ref.current;
  Object.defineProperties(box, { clientWidth: { value: width }, clientHeight: { value: height } });
}

// Dynamic imports take more than a few microtasks to land.
async function settle(h: HookHost<any>) {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await h.flush();
  }
}

beforeEach(() => {
  lw.made.splice(0);
  vi.clearAllMocks();
  vi.stubGlobal('window', {
    addEventListener: (kind: string, listener: (event: any) => void) =>
      (listeners[kind] = listener),
    removeEventListener: (kind: string) => delete listeners[kind],
  });
  vi.stubGlobal('document', { documentElement: {} });
  vi.stubGlobal('getComputedStyle', () => ({
    getPropertyValue: (name: string) => `token(${name})`,
  }));
  vi.stubGlobal(
    'MutationObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  hosts.splice(0).forEach((h) => h.unmount());
  vi.unstubAllGlobals();
});

describe('candlestick chart', () => {
  const spec = {
    candles: [
      { time: '2026-01-02', open: 10, high: 12, low: 9, close: 11, volume: 300 },
      { time: '2026-01-05', open: 11, high: 13, low: 10, close: 10.5, volume: 200 },
    ],
    lines: [{ name: 'MA5', points: [{ time: '2026-01-05', value: 10.8 }] }],
  };

  it('draws the candles, the volume bars and each line, keeping the TradingView link', async () => {
    const h = mount(() => KlineChart({ spec, height: 280 }));
    await settle(h);
    expect(lw.lib.createChart).toHaveBeenCalledOnce();
    const options = lw.lib.createChart.mock.calls[0]![1];
    expect(options.layout.attributionLogo).toBe(true);
    expect(options.layout.textColor).toBe('token(--mu)');
    expect(lw.made.map((s) => s.type)).toEqual(['candles', 'histogram', 'line']);
    expect(lw.made[0]!.options.upColor).toBe('token(--ok)');
    expect(lw.made[0]!.setData).toHaveBeenCalledWith([
      { time: '2026-01-02', open: 10, high: 12, low: 9, close: 11 },
      { time: '2026-01-05', open: 11, high: 13, low: 10, close: 10.5 },
    ]);
    expect(lw.made[1]!.setData).toHaveBeenCalledWith([
      { time: '2026-01-02', value: 300 },
      { time: '2026-01-05', value: 200 },
    ]);
    expect(lw.made[2]!.setData).toHaveBeenCalledWith([{ time: '2026-01-05', value: 10.8 }]);
  });
});

describe('Vega-Lite chart', () => {
  it('embeds without actions, without generated code and without fetching anything', async () => {
    const spec = { mark: 'bar', data: { values: [{ a: 1 }] } };
    const h = mount(() => VegaChart({ spec, height: 280 }));
    await settle(h);
    expect(vg.embed).toHaveBeenCalledOnce();
    const [, given, options] = vg.embed.mock.calls[0]!;
    expect(given).toMatchObject({
      ...spec,
      width: 'container',
      height: 'container',
      autosize: { type: 'fit', contains: 'padding' },
    });
    expect(options).toMatchObject({ mode: 'vega-lite', actions: false, ast: true });
    expect(options.expr).toBe(vg.interpreter);
    expect(options.config.background).toBe('transparent');
    expect(options.config.axis.labelColor).toBe('token(--mu)');
    await expect(options.loader.load('https://example.com/data.json')).rejects.toThrow();
    await expect(options.loader.sanitize('https://example.com/data.json')).rejects.toThrow();
    h.unmount();
    expect(vg.finalize).toHaveBeenCalledOnce();
  });
});

describe('Mermaid diagram', () => {
  it('renders in strict security mode and shows the SVG it returns', async () => {
    const spec = { source: 'classDiagram\nA --() B' };
    const h = mount(() => MermaidDiagram({ spec, height: 280 }));
    await settle(h);
    expect(mm.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ startOnLoad: false, securityLevel: 'strict', theme: 'base' }),
    );
    expect(mm.render).toHaveBeenCalledWith(expect.any(String), 'classDiagram\nA --() B');
    const svg = find(h.value, (n) => n.props.dangerouslySetInnerHTML);
    expect(svg.props.dangerouslySetInnerHTML.__html).toBe('<svg data-drawn="yes"></svg>');
  });
});

describe('graph diagram', () => {
  type Spec = Parameters<typeof GraphDiagram>[0]['spec'];
  type Laid = { id: string; position: { x: number; y: number }; width: number; height: number };
  const shop: Spec = {
    nodes: [
      { id: 'web', label: 'Storefront', kind: 'client', group: 'edge' },
      { id: 'api', label: 'Orders API', kind: 'service', group: 'core', sublabel: 'src/api' },
      { id: 'auth', label: 'Auth gate', kind: 'policy', group: 'core' },
      { id: 'jobs', label: 'Job queue', kind: 'queue', group: 'data' },
      { id: 'db', label: 'Orders DB', kind: 'store', group: 'data' },
      { id: 'cache', label: 'Cache', kind: 'store', group: 'data' },
      { id: 'pay', label: 'Payments' },
    ],
    edges: [
      { from: 'web', to: 'api', style: 'main', label: 'checkout' },
      { from: 'api', to: 'auth' },
      { from: 'api', to: 'db', style: 'data' },
      { from: 'api', to: 'jobs', style: 'async' },
      { from: 'jobs', to: 'pay' },
      { from: 'pay', to: 'api', style: 'return' },
      { from: 'api', to: 'cache' },
      { from: 'cache', to: 'api' },
    ],
    groups: [
      { id: 'core', label: 'Core' },
      { id: 'data', label: 'Data', parent: 'core' },
    ],
  };

  // ELK runs for real, and the first draw loads modules, which on a loaded machine takes any
  // number of turns; a failed layout throws out of `settle`, so this ends.
  async function drawn(spec: Spec, width: number, height: number, more: object = {}) {
    const h = mount(() => GraphDiagram({ spec, height, ...more }));
    sized(h, width, height);
    while (!nodes(h.value).some((n) => n.type === xy.ReactFlow)) await settle(h);
    return h;
  }
  const flowOf = (h: HookHost<any>) => find(h.value, (n) => n.type === xy.ReactFlow);
  const cards = (h: HookHost<any>): Laid[] =>
    flowOf(h).props.nodes.filter((n: { type: string }) => n.type === 'card');
  const overlap = (a: Laid, b: Laid) =>
    a.position.x < b.position.x + b.width &&
    b.position.x < a.position.x + a.width &&
    a.position.y < b.position.y + b.height &&
    b.position.y < a.position.y + a.height;
  // A node or edge component of the flow, drawn with the props the flow gives it.
  const drawnNode = (h: HookHost<any>, id: string) => {
    const node = flowOf(h).props.nodes.find((n: { id: string }) => n.id === id);
    return flowOf(h).props.nodeTypes[node.type]({ ...node, selected: !!node.selected });
  };

  it('gives every node a box of its own, read-only, none overlapping another', async () => {
    const h = await drawn(shop, 1200, 420);
    const laid = cards(h);
    expect(laid.map((n) => n.id)).toEqual(shop.nodes.map((n) => n.id));
    for (const node of laid) expect(node.width * node.height).toBeGreaterThan(0);
    const pairs = laid.flatMap((a, i) => laid.slice(i + 1).filter((b) => overlap(a, b)));
    expect(pairs).toEqual([]);
    const flow = flowOf(h);
    expect(flow.props.nodesDraggable).toBe(false);
    expect(flow.props.nodesConnectable).toBe(false);
  });

  it('names each node by its label and kind and draws its kind and detail line', async () => {
    const h = await drawn(shop, 1200, 420);
    const named = Object.fromEntries(
      flowOf(h)
        .props.nodes.filter((n: { type: string }) => n.type === 'card')
        .map((n: { id: string; ariaLabel: string }) => [n.id, n.ariaLabel]),
    );
    expect(named.db).toBe('Orders DB，存储');
    expect(named.auth).toBe('Auth gate，策略');
    expect(named.pay).toBe('Payments');
    expect(flowOf(h).props.nodesFocusable).toBe(true);
    const api = drawnNode(h, 'api');
    expect(api.props['data-kind']).toBe('service');
    expect(text(api)).toBe('Orders APIsrc/api');
    expect(drawnNode(h, 'pay').props['data-kind']).toBeUndefined();
  });

  it('selects a node by Enter or a click and lets it go by Esc', async () => {
    const onSelect = vi.fn();
    const h = await drawn(shop, 1200, 420, { onSelect });
    const box = find(h.value, (n) => n.props['data-direction']);
    const on = (id: string) => ({
      closest: () => ({ dataset: { id } }),
    });
    box.props.onKeyDown({ key: 'Enter', target: on('db'), preventDefault() {} });
    h.render();
    expect(onSelect).toHaveBeenCalledWith('db');
    expect(drawnNode(h, 'db').props['data-selected']).toBe(true);
    find(h.value, (n) => n.props['data-direction']).props.onKeyDown({
      key: 'Escape',
      target: on('db'),
      stopPropagation() {},
    });
    h.render();
    expect(drawnNode(h, 'db').props['data-selected']).toBeUndefined();
    flowOf(h).props.onNodeClick({}, { id: 'api', type: 'card' });
    h.render();
    expect(onSelect).toHaveBeenLastCalledWith('api');
    expect(drawnNode(h, 'api').props['data-selected']).toBe(true);
  });

  it('shows the error in place of the picture when the layout fails, with no other layout', async () => {
    const broken: Spec = { nodes: [{ id: 'a', label: 'A' }], edges: [{ from: 'a', to: 'gone' }] };
    const h = mount(() => GraphDiagram({ spec: broken, height: 280 }));
    sized(h, 1200, 280);
    await expect(settle(h)).rejects.toThrow();
    expect(nodes(h.value).some((n) => n.type === xy.ReactFlow)).toBe(false);
  });
});

describe('sandboxed page', () => {
  const frameOf = (h: HookHost<any>) => find(h.value, (n) => n.type === 'iframe');

  it('runs the page with scripts only, behind an offline policy placed first', () => {
    const h = mount(() =>
      SandboxFrame({
        spec: { html: '<p>hi</p>' },
        height: 280,
        network: false,
        onBlocked() {},
        onViewSpec() {},
      }),
    );
    const frame = frameOf(h);
    expect(frame.props.sandbox).toBe('allow-scripts');
    expect(
      frame.props.srcDoc.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"'),
    ).toBe(true);
    expect(frame.props.srcDoc).toContain("default-src 'none'");
    expect(frame.props.srcDoc).not.toContain('https:');
    expect(frame.props.srcDoc).toContain('<p>hi</p>');
    expect(frame.props.title).toBeTruthy();
  });

  it('opens only the hosts the page asked for once the network is allowed', () => {
    let network = false;
    const spec = { html: '<p>hi</p>' };
    const h = mount(() =>
      SandboxFrame({ spec, height: 280, network, onBlocked() {}, onViewSpec() {} }),
    );
    listeners.message!({ source: ownWindow, data: { blocked: 'https://api.example.com/rates' } });
    h.render();
    expect(frameOf(h).props.srcDoc).not.toContain('api.example.com');
    network = true;
    h.render();
    listeners.message!({ source: ownWindow, data: { blocked: 'https://later.example.com/x' } });
    h.render();
    const doc = frameOf(h).props.srcDoc;
    expect(doc).toContain('connect-src https://api.example.com"');
    expect(doc).toContain("script-src 'unsafe-inline' https://api.example.com;");
    expect(doc).not.toContain('https:;');
    expect(doc).not.toContain('later.example.com');
  });

  it('hears blocked requests only from its own frame', () => {
    const onBlocked = vi.fn();
    mount(() =>
      SandboxFrame({
        spec: { html: '<p>hi</p>' },
        height: 280,
        network: false,
        onBlocked,
        onViewSpec() {},
      }),
    );
    const data = { blocked: 'https://api.example.com/rates' };
    listeners.message!({ source: { name: 'another frame' }, data });
    expect(onBlocked).not.toHaveBeenCalled();
    listeners.message!({ source: ownWindow, data });
    expect(onBlocked).toHaveBeenCalledWith('https://api.example.com/rates');
  });
});

describe('table', () => {
  const spec: TableSpec = {
    columns: [
      { key: 'name', title: 'Session', type: 'text' },
      { key: 'lines', title: 'Lines', type: 'number' },
      { key: 'day', title: 'Day', type: 'date' },
    ],
    rows: [
      { name: 'beta', lines: 1200, day: '2026-03-04' },
      { name: 'alpha', lines: null, day: '2026-01-02' },
      { name: 'gamma', lines: 7 },
      { name: null, lines: 30, day: '2026-02-03' },
    ],
  };
  const rows = (tree: ReactNode) =>
    nodes(tree)
      .filter((n) => n.props.role === 'row')
      .slice(1)
      .map((row) => nodes(row.props.children).filter((n) => n.props.role === 'cell'));
  const column = (tree: ReactNode, i: number) => rows(tree).map((cells) => text(cells[i]));
  const headers = (tree: ReactNode) => nodes(tree).filter((n) => n.props.role === 'columnheader');
  const sortBy = (h: HookHost<any>, title: string) => {
    const header = headers(h.value).find((n) => text(n) === title)!;
    find(header, (n) => n.type === 'button').props.onClick();
    h.render();
  };

  it('heads each column with its title and draws a row for each row of the spec', () => {
    const h = mount(() => TableVisual({ spec }));
    expect(headers(h.value).map(text)).toEqual(['Session', 'Lines', 'Day']);
    expect(column(h.value, 0)).toEqual(['beta', 'alpha', 'gamma', '']);
  });

  it('sorts up, then down, then back to the order it came in, with missing values last', () => {
    const h = mount(() => TableVisual({ spec }));
    const sortOf = (title: string) =>
      headers(h.value).find((n) => text(n) === title)!.props['aria-sort'];
    expect(sortOf('Lines')).toBe('none');
    sortBy(h, 'Lines');
    expect(column(h.value, 0)).toEqual(['gamma', '', 'beta', 'alpha']);
    expect(sortOf('Lines')).toBe('ascending');
    sortBy(h, 'Lines');
    expect(column(h.value, 0)).toEqual(['beta', '', 'gamma', 'alpha']);
    expect(sortOf('Lines')).toBe('descending');
    sortBy(h, 'Lines');
    expect(column(h.value, 0)).toEqual(['beta', 'alpha', 'gamma', '']);
    expect(sortOf('Lines')).toBe('none');

    sortBy(h, 'Day');
    expect(column(h.value, 0)).toEqual(['alpha', '', 'beta', 'gamma']);
    sortBy(h, 'Session');
    expect(column(h.value, 0)).toEqual(['alpha', 'beta', 'gamma', '']);
    sortBy(h, 'Session');
    expect(column(h.value, 0)).toEqual(['gamma', 'beta', 'alpha', '']);
  });
});
