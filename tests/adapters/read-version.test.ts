import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, expect, it } from 'vitest';
import { readVersion } from '../../packages/adapters/src/preflight.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A launcher whose `--version` runs the shell body. */
function launcher(body: string): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-read-version-'));
  roots.push(root);
  const binary = path.join(root, 'runtime');
  writeFileSync(binary, `#!/bin/sh\n${body}\n`);
  chmodSync(binary, 0o755);
  return binary;
}

const settled = (promise: Promise<unknown>, ms: number) =>
  Promise.race([
    promise.then(
      (value) => ({ resolved: value }),
      (error: Error) => ({ rejected: error.message }),
    ),
    sleep(ms).then(() => 'still pending'),
  ]);

it('lets a hung launcher run its SIGTERM cleanup', async () => {
  const binary = launcher(`sleep 15 &\ntrap 'touch "$0.terminated"; kill $!; exit 1' TERM\nwait`);

  expect(await settled(readVersion(binary), 10000)).toMatchObject({ rejected: expect.any(String) });
  expect(existsSync(`${binary}.terminated`), 'the launcher got no SIGTERM').toBe(true);
}, 15000);

it('rejects once a launcher that ignores SIGTERM passes the deadline', async () => {
  const binary = launcher("trap '' TERM\nsleep 15");

  expect(await settled(readVersion(binary), 10000)).toEqual({
    rejected: `${binary} --version did not finish in time`,
  });
}, 15000);

it('gives the launcher end of input so one that reads stdin answers at once', async () => {
  const binary = launcher('cat >/dev/null\necho 1.2.3');

  expect(await settled(readVersion(binary), 2000)).toEqual({ resolved: '1.2.3' });
});
