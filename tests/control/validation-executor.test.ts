import { expect, it } from 'vitest';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fixture } from '../helpers.js';
import { runValidationCommand } from '../../packages/control/dist/validation-executor.js';
import type { ControlContext } from '../../packages/control/src/context.js';

/** A Control with a folder that stands for the gate candidate a verifier runs in. */
async function candidateFixture(options?: Parameters<typeof fixture>[0]) {
  const f = await fixture(options);
  const candidate = path.join(f.root, 'candidate');
  mkdirSync(candidate);
  return { ...f, candidate };
}

it('records bounded stop evidence when a verifier exceeds its timeout', async () => {
  const f = await candidateFixture();
  try {
    const result = await runValidationCommand({
      ctx: (f.control as unknown as { ctx: ControlContext }).ctx,
      key: 'check-process:timeout:0',
      argv: [process.execPath, '-e', 'setTimeout(() => {}, 10000)'],
      cwd: f.candidate,
      env: process.env,
      timeoutMs: 250,
    });
    expect(result).toMatchObject({
      timedOut: true,
      signal: 'SIGKILL',
      stopped: { reason: 'timeout', descendants: 'unconfirmed' },
    });
  } finally {
    await f.close();
  }
});
