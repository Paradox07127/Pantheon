import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Editor } from '../../apps/desktop/src/main/editors.js';
import { editorCommand } from '../../apps/desktop/src/main/open-target.js';
import { commandRuntimeLogin, commandTerminals } from '../../apps/desktop/src/main/terminals.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pantheon-platform-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const lookupOf =
  (found: Record<string, string>) =>
  (command: string): string | undefined =>
    found[command];
const editor = (id: string, cli: string): Editor => ({ id, name: id, path: cli });

const code = editor('Visual Studio Code', 'C:\\VS Code\\bin\\code.cmd');

it('opens a folder or a line of a file in the distro through cmd.exe on Windows', () => {
  expect(editorCommand('win32', code, '/home/u/my proj', undefined, undefined, 'Ubuntu')).toEqual({
    command: 'cmd.exe',
    args: [
      '/d',
      '/v:off',
      '/s',
      '/c',
      '""C:\\VS Code\\bin\\code.cmd" "--remote" "wsl+Ubuntu" "/home/u/my proj""',
    ],
    verbatim: true,
  });
  expect(editorCommand('win32', code, '/home/u/a.ts', 3, 4, 'Ubuntu').args.at(-1)).toBe(
    '""C:\\VS Code\\bin\\code.cmd" "--remote" "wsl+Ubuntu" "-g" "/home/u/a.ts:3:4""',
  );
});

it('refuses to hand cmd.exe a word with a quote or a percent sign', () => {
  const open = (target: string, line?: number) =>
    editorCommand('win32', code, target, line, undefined, 'Ubuntu');
  expect(() => open('/home/u/a"&calc&".txt')).toThrow(/cmd\.exe/);
  expect(() => open('/home/u/%PATH%.txt')).toThrow(/cmd\.exe/);
  expect(() => open('/home/u/a.ts', '1"&calc&"' as unknown as number)).toThrow(/cmd\.exe/);
});

it('opens the selected terminal for a known runtime and refuses any other', async () => {
  const settings = path.join(tempDir(), 'settings.json');
  writeFileSync(settings, JSON.stringify({ terminal: 'kitty' }));
  const installed = commandTerminals(
    'linux',
    lookupOf({ konsole: '/bin/konsole', kitty: '/bin/kitty' }),
  );
  const ran: { command: string; args: string[] }[] = [];
  const run = async (launch: { command: string; args: string[] }) => {
    ran.push(launch);
    return { ok: true as const, value: null };
  };
  expect(await commandRuntimeLogin('codex', 'linux', installed, settings, undefined, run)).toEqual({
    ok: true,
    value: undefined,
  });
  const refused = await commandRuntimeLogin('bash', 'linux', installed, settings, undefined, run);
  expect(!refused.ok && refused.error.code).toBe('unknown_runtime');
  expect(ran).toEqual([{ command: '/bin/kitty', args: ['-e', 'bash', '-lic', 'codex login'] }]);
});
