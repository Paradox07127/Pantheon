import { expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('../../apps/web/src', import.meta.url));
const owner = path.join('components', 'ConfirmDialog.tsx');
const allowed = new Set([path.join('screens', 'sessions', 'panel.tsx')]);

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return tsxFiles(full);
    return entry.name.endsWith('.tsx') ? [full] : [];
  });
}

it('draws confirm dialogs only through ConfirmDialog', () => {
  const found: string[] = [];
  for (const file of tsxFiles(src)) {
    const rel = path.relative(src, file);
    if (rel === owner || allowed.has(rel)) continue;
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (line.includes('pj-rm pop')) found.push(`${rel}:${i + 1}`);
      });
  }
  expect(found).toEqual([]);
});
