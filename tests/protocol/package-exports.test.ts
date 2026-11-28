import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SELF = relative(ROOT, fileURLToPath(import.meta.url))
  .split(sep)
  .join('/');

// workbench-session.ts, NeedsPopover.tsx, need-actions.ts, panel.tsx: another change owns them.
// MemoryOrigin, ProjectReadState: declaration files of other modules name them.
const ALLOWED = [
  'packages/control/src/workbench-session.ts WORKBENCH_TURN_MS',
  'packages/control/src/workbench-session.ts prefetchedPaths',
  'packages/control/src/workbench-session.ts discardSession',
  'packages/control/src/workbench-session.ts readMergeStates',
  'packages/control/src/workbench-session.ts admitMerge',
  'packages/control/src/workbench-session.ts SessionOpening',
  'packages/control/src/workbench-session.ts changeModel',
  'packages/domain/src/memory.ts MemoryOrigin',
  'apps/web/src/components/NeedsPopover.tsx needsGlyph',
  'apps/web/src/data/need-actions.ts CONTINUE_INPUT',
  'apps/web/src/data/need-actions.ts needSession',
  'apps/web/src/data/project-read.ts ProjectReadState',
  'apps/web/src/screens/sessions/panel.tsx storyByText',
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory())
      return entry.name === 'node_modules' || entry.name === 'dist' ? [] : sourceFiles(path);
    return /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name) ? [path] : [];
  });
}

const subdirs = (dir: string) =>
  readdirSync(join(ROOT, dir), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `${dir}/${entry.name}/src`);

const DECLARED =
  /^export\s+(?:async\s+)?(?:function\*?|const|let|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm;
const LISTED = /^export\s+(?:type\s+)?\{([^}]*)\}/gm;
const IDENTIFIER = /[A-Za-z_$][\w$]*/g;

interface Exported {
  file: string;
  line: number;
  name: string;
}

function exportsOf(file: string): Exported[] {
  const text = readFileSync(join(ROOT, file), 'utf8');
  const line = (index: number) => text.slice(0, index).split('\n').length;
  const found: Exported[] = [];
  for (const m of text.matchAll(DECLARED)) found.push({ file, line: line(m.index), name: m[1]! });
  for (const m of text.matchAll(LISTED))
    for (const item of m[1]!.split(',')) {
      const name = item
        .trim()
        .replace(/^type\s+/, '')
        .split(/\s+as\s+/)
        .at(-1);
      if (name) found.push({ file, line: line(m.index), name });
    }
  return found;
}

it('every export of every package and app has a user outside its own file', () => {
  const searched = [...subdirs('packages'), ...subdirs('apps'), 'tests', 'scripts']
    .flatMap((dir) => sourceFiles(join(ROOT, dir)))
    .map((path) => relative(ROOT, path).split(sep).join('/'))
    .filter((file) => file !== SELF);
  const identifiers = new Map(
    searched.map((file) => [
      file,
      new Set(readFileSync(join(ROOT, file), 'utf8').match(IDENTIFIER)),
    ]),
  );
  const unused = searched
    .filter((file) => /^(packages|apps)\/[^/]+\/src\/.+\.(ts|tsx|mts|cts)$/.test(file))
    .filter((file) => !/^packages\/[^/]+\/src\/index\.ts$/.test(file))
    .flatMap(exportsOf)
    .filter(({ file, name }) =>
      [...identifiers].every(([other, names]) => other === file || !names.has(name)),
    );
  expect(
    unused.map(({ file, name }) => `${file} ${name}`),
    unused.map(({ file, line, name }) => `${file}:${line} ${name}`).join('\n'),
  ).toEqual(ALLOWED);
});
