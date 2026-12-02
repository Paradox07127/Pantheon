import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import { HookHost, find, named, nodes } from './web-hook-host.js';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);

import type { VisualContent } from '@pantheon/domain';
import { TimelineChart } from '@/components/visual/TimelineChart';
import { type TimelineSpec } from '@/components/visual/timeline-layout';
import { VisualFrame } from '@/components/visual/VisualCard';
import { zh } from './i18n-setup.js';

const fixture = (name: string): TimelineSpec =>
  JSON.parse(readFileSync(new URL(`../fixtures/timeline/${name}.json`, import.meta.url), 'utf8'));
const incident = fixture('payment-incident');
const checkout = fixture('checkout-waterfall');

const hosts: HookHost<any>[] = [];
// Gives the measured box its width before the effects read it.
function mount<T>(body: () => T, width: number) {
  const h = new HookHost(body, (tree) => {
    for (const node of nodes(tree as ReactNode))
      if (node.props.ref && typeof node.props.ref === 'object')
        node.props.ref.current ??= { clientWidth: width };
  });
  hosts.push(h);
  h.render();
  return h;
}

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
  hosts.splice(0).forEach((h) => h.unmount());
  vi.unstubAllGlobals();
});

describe('timeline chart', () => {
  const draw = (spec: TimelineSpec, width = 760) =>
    mount(() => TimelineChart({ spec, height: 280 }), width);
  const reachable = (tree: ReactNode) => nodes(tree).filter((n) => n.props.tabIndex === 0);

  it('gives every item a keyboard stop named by its label, time and detail', () => {
    for (const spec of [incident, checkout]) {
      const h = draw(spec);
      const stops = reachable(h.value).map((n) => n.props['aria-label'] as string);
      expect(stops).toHaveLength(spec.items.length);
      for (const item of spec.items) {
        const name = stops.find((stop) => stop.startsWith(item.label));
        expect(name, item.label).toBeDefined();
        if (item.detail) expect(name).toContain(item.detail);
      }
    }
    const stops = reachable(draw(incident).value).map((n) => n.props['aria-label']);
    expect(stops[0]).toContain('10:00');
    const spans = reachable(draw(checkout).value).map((n) => n.props['aria-label']);
    expect(spans[0]).toContain('1200');
  });
});

describe('a timeline card', () => {
  it('draws the timeline with its spec and keeps its items in reach', () => {
    const content: VisualContent = { kind: 'timeline', spec: incident };
    const frame = mount(() => VisualFrame({ title: 'Incident', content, size: 'M' }), 760);
    const chart = named(frame.value, 'TimelineChart') as ReactElement<any>;
    expect(chart.props.spec).toEqual(incident);
    const picture = find(frame.value, (n) => n.props.className === 'vis-body');
    // Its items take the keyboard focus, which an image role would hide.
    expect(picture.props.role).toBe('group');
    expect(picture.props['aria-label']).toContain('Incident');
    expect(picture.props['aria-label']).toContain(zh('visual.timeline.kind'));
  });
});
