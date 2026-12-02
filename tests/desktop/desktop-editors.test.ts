import { afterEach, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chooseEditor, openWithEditor } from '../../apps/desktop/src/main/editors.js';
import {
  chooseTerminal,
  listTerminals,
  openWithTerminal,
} from '../../apps/desktop/src/main/terminals.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-editors-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
/** Creates an applications root holding an empty bundle directory per name. */
function applications(root: string, name: string, ...apps: string[]): string {
  const directory = path.join(root, name);
  for (const app of apps) mkdirSync(path.join(directory, `${app}.app`), { recursive: true });
  mkdirSync(directory, { recursive: true });
  return directory;
}

it('opens with the selected editor bundle and launches nothing when no editor is installed', async () => {
  const root = tempRoot();
  const settings = path.join(root, 'settings.json');
  const apps = applications(root, 'Applications', 'Visual Studio Code', 'Cursor');
  const opened: string[] = [];
  const open = async (bundle: string) => {
    opened.push(bundle);
    return { ok: true as const, value: null };
  };
  chooseEditor('Cursor', [apps], settings);
  expect(await openWithEditor([apps], settings, open)).toEqual({ ok: true, value: null });
  expect(opened).toEqual([path.join(apps, 'Cursor.app')]);
  expect(await openWithEditor([applications(root, 'empty')], settings, open)).toMatchObject({
    ok: false,
    error: { code: 'editor_unavailable' },
  });
  expect(opened).toHaveLength(1);
});

it('opens the chosen terminal, falls back to the first installed one, and finally Terminal', async () => {
  const root = tempRoot();
  const settings = path.join(root, 'settings.json');
  const apps = applications(root, 'Applications', 'Ghostty', 'iTerm', 'Terminal');
  expect(listTerminals([apps], settings)).toEqual({
    ok: true,
    value: {
      terminals: [
        { id: 'Terminal', name: 'Terminal' },
        { id: 'iTerm', name: 'iTerm' },
        { id: 'Ghostty', name: 'Ghostty' },
      ],
      selected: 'Terminal',
    },
  });
  const opened: string[] = [];
  const open = async (bundle: string) => {
    opened.push(bundle);
    return { ok: true as const, value: null };
  };
  expect(chooseTerminal('Ghostty', [apps], settings)).toEqual({ ok: true, value: null });
  expect(listTerminals([apps], settings)).toMatchObject({ value: { selected: 'Ghostty' } });
  expect(await openWithTerminal([apps], settings, open)).toEqual({ ok: true, value: null });
  rmSync(path.join(apps, 'Ghostty.app'), { recursive: true });
  expect(listTerminals([apps], settings)).toMatchObject({ value: { selected: 'Terminal' } });
  await openWithTerminal([apps], settings, open);
  rmSync(path.join(apps, 'Terminal.app'), { recursive: true });
  expect(listTerminals([apps], settings)).toMatchObject({ value: { selected: 'iTerm' } });
  await openWithTerminal([apps], settings, open);
  rmSync(path.join(apps, 'iTerm.app'), { recursive: true });
  expect(listTerminals([apps], settings)).toEqual({
    ok: true,
    value: { terminals: [], selected: null },
  });
  expect(await openWithTerminal([apps], settings, open)).toEqual({ ok: true, value: null });
  expect(opened).toEqual([
    path.join(apps, 'Ghostty.app'),
    path.join(apps, 'Terminal.app'),
    path.join(apps, 'iTerm.app'),
    'Terminal',
  ]);
});
