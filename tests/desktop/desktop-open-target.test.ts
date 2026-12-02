import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { editorLaunch, resolveFile, webLink } from '../../apps/desktop/src/main/open-target.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
const tempDir = (): string => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pantheon-open-')));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const file = (at: string, text = ''): string => {
  mkdirSync(path.dirname(at), { recursive: true });
  writeFileSync(at, text);
  return at;
};

describe('webLink', () => {
  it('refuses other protocols and unparsable input', () => {
    for (const url of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'vscode://file/a',
      'smb://host/share',
      'not a url',
    ])
      expect(webLink(url)).toBeNull();
  });
});

describe('resolveFile', () => {
  it('refuses a path that climbs out of the roots', () => {
    const parent = tempDir();
    const root = path.join(parent, 'root');
    mkdirSync(root);
    const escaped = file(path.join(parent, 'secret.txt'));
    expect(resolveFile({ path: '../secret.txt' }, [root])).toBeNull();
    expect(resolveFile({ path: escaped }, [root])).toBeNull();
  });
  it('refuses a symlink that points outside the roots', () => {
    const root = tempDir();
    const outside = tempDir();
    const secret = file(path.join(outside, 'secret.txt'));
    symlinkSync(secret, path.join(root, 'link.txt'));
    expect(resolveFile({ path: 'link.txt' }, [root])).toBeNull();
  });
});

describe('editorLaunch', () => {
  const editor = (dir: string, id: string) => ({ id, name: id, path: path.join(dir, `${id}.app`) });

  it('jumps to the line and column with the VS Code command line tool', () => {
    const dir = tempDir();
    const vscode = editor(dir, 'Visual Studio Code');
    const cli = file(path.join(vscode.path, 'Contents/Resources/app/bin/code'));
    expect(editorLaunch(vscode, '/p/a.ts', 42, 7)).toEqual({
      command: cli,
      args: ['-g', '/p/a.ts:42:7'],
    });
  });
});
