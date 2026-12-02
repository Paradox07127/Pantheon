import { expect, it } from 'vitest';
import { inputSchemas } from '@pantheon/protocol';

it.each([
  ['vega-lite', { data: { values: [{ x: 1 }] }, mark: 'bar' }],
  ['kline', { candles: [{ time: '2026-01-01', open: 1, high: 3, low: 0, close: 2 }] }],
  ['mermaid', { source: 'graph LR; a-->b' }],
  ['graph', { nodes: [{ id: 'a', label: 'A' }], edges: [] }],
  ['html', { html: '<!doctype html><html><body>Chart</body></html>' }],
  [
    'table',
    {
      columns: [
        { key: 'name', title: 'Name', type: 'text' },
        { key: 'value', title: 'Value', type: 'number' },
        { key: 'date', title: 'Date', type: 'date' },
      ],
      rows: [
        { name: 'First', value: 2, date: '2026-01-01' },
        { name: '', value: null, date: '2026-01-02T12:30:00Z' },
        { name: null, date: '2026-01-02T12:30:00+08:00' },
        { date: '2026-01-02T12:30:00' },
        { name: null, value: null, date: null },
        {},
      ],
      sort: { key: 'value', direction: 'desc' },
    },
  ],
])('accepts an inline %s visual', (kind, spec) => {
  expect(inputSchemas['visual.draw'].safeParse({ title: 'Chart', kind, spec }).success).toBe(true);
});

it('declares strict user commands and bounds visual titles', () => {
  for (const [type, input] of [
    ['visual.read', { visual_id: 'chart' }],
    ['visual.list', { project_id: 'project', pinned: true, session_id: 'session' }],
    ['visual.pin', { visual_id: 'chart', size: 'M' }],
    ['visual.unpin', { visual_id: 'chart' }],
    ['visual.arrange', { project_id: 'project', order: ['chart'] }],
  ] as const) {
    expect(inputSchemas[type].safeParse(input).success).toBe(true);
    expect(inputSchemas[type].safeParse({ ...input, extra: true }).success).toBe(false);
  }
  for (const title of ['', 'x'.repeat(121)])
    expect(
      inputSchemas['visual.draw'].safeParse({
        title,
        kind: 'mermaid',
        spec: { source: 'graph LR' },
      }).success,
    ).toBe(false);
  expect(
    inputSchemas['visual.draw'].safeParse({
      title: 'Chart',
      kind: 'html',
      spec: { html: 'x' },
      session_id: 'session',
    }).success,
  ).toBe(false);
});
