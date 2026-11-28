import { expect, it } from 'vitest';

it('lands on 00:00 when the start day has no midnight because clocks spring forward at 00:00', async () => {
  const { midnight } = await import('../../packages/control/dist/time.js');
  const zone = process.env.TZ;
  process.env.TZ = 'America/Santiago';
  try {
    const at = new Date(2024, 8, 8, 3).getTime();
    const day = new Date(midnight(at, -89));
    expect([day.getFullYear(), day.getMonth() + 1, day.getDate(), day.getHours()]).toEqual([
      2024, 6, 11, 0,
    ]);
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});
