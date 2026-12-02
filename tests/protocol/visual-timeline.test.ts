import { expect, it } from 'vitest';
import { visualSpecs } from '@pantheon/protocol';

it('accepts events and spans on one clock in Unix ms and ISO date-times', () => {
  const spec = {
    unit: 'time',
    items: [
      { id: 'start', label: 'Start', at: 1_763_431_200_000 },
      { id: 'build', label: 'Build', at: '2025-11-18T10:00:00Z', end: '2025-11-18T10:04:00Z' },
      { id: 'test', label: 'Test', at: '2025-11-18T10:01:00Z', end: 1_763_460_300_000 },
    ],
  };
  expect(visualSpecs.timeline.safeParse(spec).success).toBe(true);
});
