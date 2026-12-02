import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import { HookHost, find, named, nodes, text } from './web-hook-host.js';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);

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

import { MermaidDiagram } from '@/components/visual/MermaidDiagram';
import { parseMermaid } from '@/components/visual/mermaid-model';
import type { Mermaid } from '../../apps/web/node_modules/mermaid/dist/mermaid.js';
import { zh, zhf } from './i18n-setup.js';

// Mermaid cleans flowchart and state labels with DOMPurify, which finds no DOM here to clean
// with; mermaid's own copy lets labels through as written.
const purify = createRequire(
  realpathSync(
    fileURLToPath(new URL('../../apps/web/node_modules/mermaid/package.json', import.meta.url)),
  ),
)
  .resolve('dompurify')
  .replace(/purify\.cjs\.js$/, 'purify.es.mjs');
Object.assign((await import(pathToFileURL(purify).href)).default, {
  sanitize: (label: string) => label,
  addHook() {},
});

// The real parser: these tests read what mermaid itself makes of a source.
const { default: mermaid } = await vi.importActual<{ default: Mermaid }>(
  '../../apps/web/node_modules/mermaid/dist/mermaid.core.mjs',
);
// ELK's layout code binds the globals it finds when the first ELK is made, so that happens before
// a test stubs window.
new (await import('../../apps/web/node_modules/elkjs/lib/elk.bundled.js')).default();

const hosts: HookHost<any>[] = [];
const sizes: Record<string, string> = { '--fs-xs': '12px', '--fs-sm': '13px' };

function mount<T>(body: () => T) {
  const h = new HookHost(body, (tree) => {
    for (const node of nodes(tree as ReactNode))
      if (node.props.ref && typeof node.props.ref === 'object') node.props.ref.current ??= {};
  });
  hosts.push(h);
  h.render();
  return h;
}

// Dynamic imports and the layout take more than a few microtasks to land.
async function settle(h: HookHost<any>) {
  for (let i = 0; i < 40; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await h.flush();
  }
}

/** The elements a tree draws, with the hook-free components in it rendered in place. */
function drawn(tree: ReactNode): ReactElement<any>[] {
  if (Array.isArray(tree)) return tree.flatMap(drawn);
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return [];
  const node = tree as ReactElement<any>;
  if (typeof node.type === 'function')
    return drawn((node.type as (props: unknown) => ReactNode)(node.props));
  return [node, ...drawn(node.props.children)];
}
const words = (node: ReactElement<any>): string =>
  [node, ...drawn(node.props.children)]
    .flatMap((n) => [n.props.children].flat())
    .filter((c) => typeof c === 'string' || typeof c === 'number')
    .join(' ');

/** Draws a source in a box of the given size and returns what the diagram component drew. */
async function picture(source: string, component: string, box = { width: 1200, height: 720 }) {
  const spec = { source };
  const h = mount(() => MermaidDiagram({ spec, height: box.height }));
  const at = nodes(h.value).find((n) => n.props.ref?.current)!.props.ref.current;
  Object.defineProperties(at, {
    clientWidth: { value: box.width },
    clientHeight: { value: box.height },
  });
  await settle(h);
  const shown = named(h.value, component);
  const inner = mount(() => (shown.type as (props: unknown) => ReactNode)(shown.props));
  const elements = drawn(inner.value);
  return { h, elements, svg: elements.find((n) => n.type === 'svg')! };
}

beforeEach(() => {
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('document', { documentElement: {} });
  vi.stubGlobal('getComputedStyle', () => ({
    getPropertyValue: (name: string) => sizes[name] ?? '#808080',
  }));
  vi.stubGlobal(
    'MutationObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
});
afterEach(() => {
  hosts.splice(0).forEach((h) => h.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const ORDERS = `erDiagram
  customer["customer · accounts"] {
    bigint id PK
    varchar(255) email UK "login name"
    bigint org_id FK,UK
  }
  customer ||--o{ order : "places"
  order }|..|| customer : ""
  order |o--|{ line : has`;

const CHECKOUT = `sequenceDiagram
  autonumber
  actor user as User<br/>browser session
  participant api as API
  participant db@{ "type": "database" }
  user->>+api: open
  api-)db: write
  db-->>api: rows
  api-->>-user: done
  Note right of db: slow disk
  Note over user,api: handshake
  loop every 5s
    api->>db: poll
    alt hit
      db-->>api: row
    else miss
      db--)api: none
    end
  end
  api-->db: ping`;

const SHOP = `flowchart LR
  subgraph shop [Shop]
    web[Storefront]:::client
    api["Orders API<br>src/api"]
    subgraph data [Data]
      db[(Orders DB)]
      jobs[(Jobs)]:::queue
    end
  end
  check{Paid?}
  web ==> api
  api --> check
  check -->|yes| db
  check -.->|later| jobs
  api <--> auth[Auth]
  class auth policy
  classDef slow fill:#f00
  style api fill:#0f0
  linkStyle 0 stroke:#f00
  click web "https://example.com"`;

const SHAPES = `classDiagram
  direction TB
  namespace Geometry {
    class Shape {
      <<interface>>
      +area() double
    }
    class Square~T~ {
      -int side
      label: String
      +area() double
      +resize(int factor)$ void
    }
  }
  class Canvas["Drawing canvas"] {
    #List~Shape~ shapes
    +draw()*
  }
  class Base
  <<abstract>> Base
  Shape <|.. Square : implements
  Base <|-- Canvas
  Canvas "1" *-- "many" Shape : holds
  Square --o Canvas
  Canvas --> Base
  Square ..> Base
  Base -- Shape
  note for Canvas "draws in order\\nback to front"
  click Canvas href "https://example.com"
  style Base fill:#f00`;

describe('mermaid model', () => {
  it('reads a flowchart as a graph with its groups, kinds, decisions and edge styles', async () => {
    expect(await parseMermaid(mermaid, SHOP, 'flowchart')).toEqual({
      type: 'flowchart',
      model: {
        direction: 'LR',
        nodes: [
          { id: 'web', label: 'Storefront', kind: 'client', group: 'shop' },
          { id: 'api', label: 'Orders API', sublabel: 'src/api', group: 'shop' },
          { id: 'db', label: 'Orders DB', kind: 'store', group: 'data' },
          { id: 'jobs', label: 'Jobs', kind: 'queue', group: 'data' },
          { id: 'check', label: 'Paid?', shape: 'decision' },
          { id: 'auth', label: 'Auth', kind: 'policy' },
        ],
        edges: [
          { from: 'web', to: 'api', style: 'main' },
          { from: 'api', to: 'check' },
          { from: 'check', to: 'db', label: 'yes' },
          { from: 'check', to: 'jobs', label: 'later', style: 'async' },
          // Both ways: the graph draws one edge with a head at each end.
          { from: 'api', to: 'auth' },
          { from: 'auth', to: 'api' },
        ],
        groups: [
          { id: 'data', label: 'Data', parent: 'shop' },
          { id: 'shop', label: 'Shop' },
        ],
      },
    });
  });
});

describe('ER diagram', () => {
  it('draws its own tables instead of mermaid picture, named by its counts', async () => {
    const render = vi.spyOn(mermaid, 'render');
    const { svg, elements } = await picture(ORDERS, 'ErDiagram');
    expect(render).not.toHaveBeenCalled();
    expect(svg.props.role).toBe('img');
    expect(svg.props['aria-label']).toBe(zhf('visual.mermaid.er', { tables: 3, relationships: 3 }));
    const shown = elements.map(words).join(' ');
    for (const word of ['customer', 'accounts', 'email', 'varchar(255)', 'FK,UK', 'places'])
      expect(shown).toContain(word);
  });

  it('shows the error mermaid gives for a source it cannot parse, and draws nothing', async () => {
    const render = vi.spyOn(mermaid, 'render');
    const source = 'erDiagram\n  customer ||--o order : places';
    const expected = await mermaid.parse(source).catch((error: Error) => error.message);
    const h = mount(() => MermaidDiagram({ spec: { source }, height: 280 }));
    await expect(settle(h)).rejects.toThrow(expected as string);
    expect(expected).toMatch(/^Parse error on line 2/);
    expect(render).not.toHaveBeenCalled();
  });
});

describe('sequence diagram', () => {
  it('draws its own participants and rows, named by its counts', async () => {
    const render = vi.spyOn(mermaid, 'render');
    const { svg, elements } = await picture(CHECKOUT, 'SequenceDiagram');
    expect(render).not.toHaveBeenCalled();
    expect(svg.props.role).toBe('img');
    expect(svg.props['aria-label']).toBe(
      zhf('visual.mermaid.sequence', { participants: 3, messages: 8, segments: 2 }),
    );
    const shown = elements.map(words).join(' ');
    for (const word of ['User', 'browser session', 'slow disk', 'handshake', 'ping'])
      expect(shown).toContain(word);
  });
});

describe('class diagram', () => {
  it('draws its own class cards, namespace and note instead of mermaid picture, named by its counts', async () => {
    const render = vi.spyOn(mermaid, 'render');
    const { svg, elements } = await picture(SHAPES, 'ClassDiagram');
    expect(render).not.toHaveBeenCalled();
    expect(svg.props.role).toBe('img');
    expect(svg.props['aria-label']).toBe(zhf('visual.mermaid.class', { classes: 4, relations: 7 }));
    const texts = elements.filter((n) => n.type === 'text').map(words);
    for (const word of [
      'Shape',
      'Square <T>',
      'Drawing canvas',
      'Base',
      '«interface»',
      '«abstract»',
      'area()',
      'double',
      'side',
      'int',
      'label',
      'String',
      'resize(int factor)',
      'void',
      'shapes',
      'List<Shape>',
      'draw()',
      'implements',
      'holds',
      '1',
      'many',
      'Geometry',
      'draws in order',
      'back to front',
    ])
      expect(texts).toContain(word);
  });
});

describe('flowchart and state diagram', () => {
  // The graph the diagram hands its parse to, laid out by ELK in a box of the given size.
  async function graph(source: string, more: object = {}) {
    const h = mount(() => MermaidDiagram({ spec: { source }, height: 420, ...more }));
    await settle(h);
    const shown = named(h.value, 'GraphDiagram');
    const g = mount(() => (shown.type as (props: unknown) => ReactNode)(shown.props));
    Object.defineProperties(find(g.value, (n) => n.props.ref?.current).props.ref.current, {
      clientWidth: { value: 1200 },
      clientHeight: { value: 420 },
    });
    for (let i = 0; i < 10 && !nodes(g.value).some((n) => n.type === xy.ReactFlow); i++)
      await settle(g);
    return { shown, flow: find(g.value, (n) => n.type === xy.ReactFlow) };
  }
  const kind = (label: string, name: string) =>
    zhf('visual.graph.node', { label, kind: zh(`visual.graph.kind.${name}`) });

  it("draws a flowchart with Pantheon's node cards, named by their labels, instead of mermaid's picture", async () => {
    const render = vi.spyOn(mermaid, 'render');
    const { flow } = await graph(SHOP);
    expect(render).not.toHaveBeenCalled();
    const cards = flow.props.nodes.filter((n: { type: string }) => n.type === 'card');
    expect(cards.map((n: { ariaLabel: string }) => n.ariaLabel)).toEqual([
      kind('Storefront', 'client'),
      'Orders API',
      kind('Orders DB', 'store'),
      kind('Jobs', 'queue'),
      'Paid?',
      kind('Auth', 'policy'),
    ]);
    const api = cards.find((n: { id: string }) => n.id === 'api');
    expect(text(flow.props.nodeTypes.card({ ...api, selected: false }))).toBe('Orders APIsrc/api');
    const groups = flow.props.nodes.filter((n: { type: string }) => n.type === 'group');
    expect(groups.map((n: { id: string }) => n.id).sort()).toEqual(['group:data', 'group:shop']);
  });
});
