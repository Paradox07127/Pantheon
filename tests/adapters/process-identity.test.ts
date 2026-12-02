import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { readProcessIdentity } from '../../packages/adapters/src/process.js';

it('reads a live process start time from the kernel', () => {
  const identity = readProcessIdentity(process.pid);
  expect(identity).toEqual({ pid: process.pid, start_time_us: expect.any(Number) });
  const started = (Date.now() - process.uptime() * 1000) * 1000;
  expect(Math.abs(identity!.start_time_us! - started)).toBeLessThan(1_000_000);
  expect(readProcessIdentity(process.pid)).toEqual(identity);
});

it('reports an exited process as absent', async () => {
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  expect(readProcessIdentity(child.pid!)).toBeUndefined();
});
