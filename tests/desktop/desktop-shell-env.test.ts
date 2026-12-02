import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shellPath } from '../../apps/desktop/src/main/shell-env.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-shell-env-'));
  roots.push(root);
  return root;
}
/** A stand-in for `$SHELL -ilc <script>` that prints rc noise around the script's output. */
function fakeShell(root: string, body: string): string {
  const shell = path.join(root, 'shell');
  writeFileSync(shell, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return shell;
}
const noisyShell = (root: string, PATH: string) =>
  fakeShell(root, `echo 'Last login: today'\nPATH=${PATH}\neval "$2"\necho 'rc done'`);

it('captures the login shell PATH and caches it when nothing is cached yet', async () => {
  const root = tempRoot();
  const cache = path.join(root, 'shell-env.json');
  const shell = noisyShell(root, '/login/bin:/usr/bin:/bin');
  expect(await shellPath(cache, { shell })).toBe('/login/bin:/usr/bin:/bin');
  expect(JSON.parse(readFileSync(cache, 'utf8')).path).toBe('/login/bin:/usr/bin:/bin');
});
