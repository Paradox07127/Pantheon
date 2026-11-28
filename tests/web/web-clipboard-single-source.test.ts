import { expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('../../apps/web/src', import.meta.url));
const owner = path.join('lib', 'clipboard.ts');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

it('writes the clipboard only through copyText', () => {
  const found: string[] = [];
  for (const file of sourceFiles(src)) {
    const rel = path.relative(src, file);
    if (rel === owner) continue;
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (line.includes('navigator.clipboard')) found.push(`${rel}:${i + 1}`);
      });
  }
  expect(found).toEqual([]);
});
