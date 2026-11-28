import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

interface ModuleRef {
  file: string;
  line: number;
  statement: string;
  specifier: string;
  typeOnly: boolean;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(path);
    return /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name) ? [path] : [];
  });
}

const STATIC = /^[ \t]*(import|export)(\s+type\b)?([^;'"`]*?)\bfrom\s*(['"])([^'"]+)\4/gm;
const BARE = /^[ \t]*import\s*(['"])([^'"]+)\1/gm;
const DYNAMIC = /\b(?:import|require)\s*\(\s*(['"`])([^'"`]+)\1/g;

function moduleRefs(file: string): ModuleRef[] {
  const text = readFileSync(file, 'utf8');
  const refs: ModuleRef[] = [];
  const add = (match: RegExpExecArray, specifier: string, typeOnly: boolean) =>
    refs.push({
      file: relative(ROOT, file),
      line: text.slice(0, match.index).split('\n').length,
      statement: match[0].trim().replace(/\s+/g, ' '),
      specifier,
      typeOnly,
    });
  for (const m of text.matchAll(STATIC)) add(m, m[5]!, Boolean(m[2]));
  for (const m of text.matchAll(BARE)) add(m, m[2]!, false);
  for (const m of text.matchAll(DYNAMIC)) add(m, m[2]!, false);
  return refs;
}

function refsUnder(...dirs: string[]): ModuleRef[] {
  return dirs.flatMap((dir) => sourceFiles(join(ROOT, dir)).flatMap(moduleRefs));
}

function resolvedPath(ref: ModuleRef): string | undefined {
  if (!ref.specifier.startsWith('.')) return undefined;
  return relative(ROOT, resolve(ROOT, dirname(ref.file), ref.specifier))
    .split(sep)
    .join('/');
}

const describeRef = (ref: ModuleRef) => `${ref.file}:${ref.line}: ${ref.statement}`;

const appDirs = readdirSync(join(ROOT, 'apps'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => `apps/${entry.name}/src`);

describe('package dependency direction', () => {
  it('keeps packages/domain free of workspace packages and of paths outside it', () => {
    const violations = refsUnder('packages/domain/src')
      .filter((ref) => {
        if (ref.specifier.startsWith('@pantheon/')) return true;
        const target = resolvedPath(ref);
        return target !== undefined && !target.startsWith('packages/domain/');
      })
      .map(describeRef);
    expect(violations).toEqual([]);
  });

  it('lets packages/protocol reach @pantheon/domain only through type-only imports and exports', () => {
    const violations = refsUnder('packages/protocol/src')
      .filter(
        (ref) =>
          (ref.specifier === '@pantheon/domain' || ref.specifier.startsWith('@pantheon/domain/')) &&
          !ref.typeOnly,
      )
      .map(describeRef);
    expect(violations).toEqual([]);
  });

  it('keeps apps on the @pantheon/control entry point and out of its internal files', () => {
    const violations = refsUnder(...appDirs)
      .filter((ref) => {
        if (ref.specifier.startsWith('@pantheon/control/')) return true;
        const target = resolvedPath(ref);
        return target !== undefined && target.startsWith('packages/control/');
      })
      .map(describeRef);
    expect(violations).toEqual([]);
  });
});

// Import cycles that already exist. A cycle may shrink or vanish; any other cycle fails.
// When a cycle is broken, delete its files here so it cannot come back.
const KNOWN_CYCLES: Record<string, string[][]> = {
  'packages/control/src': [
    [
      'agent.ts',
      'approvals.ts',
      'baseline.ts',
      'change-story-evidence.ts',
      'change-story.ts',
      'changes.ts',
      'checkpoint.ts',
      'conductor.ts',
      'dependency-folders.ts',
      'environment-check.ts',
      'folder-changes.ts',
      'github.ts',
      'import-candidates.ts',
      'in-place-session.ts',
      'landing-diff.ts',
      'landing.ts',
      'needs-you-approvals.ts',
      'needs-you-sessions.ts',
      'needs-you-settings.ts',
      'needs-you-workflow.ts',
      'needs-you.ts',
      'project-landings.ts',
      'project.ts',
      'provisioning.ts',
      'remote-workspace.ts',
      'repo-write.ts',
      'review.ts',
      'routines.ts',
      'runtime-review.ts',
      'runtime-status.ts',
      'session-recap.ts',
      'session-stall.ts',
      'session-wake.ts',
      'session.ts',
      'signals.ts',
      'timers.ts',
      'trace-view.ts',
      'validation-executor.ts',
      'workbench-session.ts',
      'workspace-removal.ts',
      'workspace.ts',
    ],
    ['memory-catalog.ts', 'memory.ts'],
  ],
  'apps/web/src': [
    [
      'screens/settings/AppearancePage.tsx',
      'screens/settings/ConnectionsPage.tsx',
      'screens/settings/DataPage.tsx',
      'screens/settings/DevicesPage.tsx',
      'screens/settings/DiffPage.tsx',
      'screens/settings/EditorPage.tsx',
      'screens/settings/ExtensionsPage.tsx',
      'screens/settings/GatesPage.tsx',
      'screens/settings/GeneralPage.tsx',
      'screens/settings/HarnessPage.tsx',
      'screens/settings/NotificationsPage.tsx',
      'screens/settings/Overrides.tsx',
      'screens/settings/PermissionsPage.tsx',
      'screens/settings/ProjectListPage.tsx',
      'screens/settings/ProjectSettingsScreen.tsx',
      'screens/settings/ProjectsPage.tsx',
      'screens/settings/SessionDefaultsPage.tsx',
      'screens/settings/SessionDisplayPage.tsx',
      'screens/settings/SpawnPolicy.tsx',
      'screens/settings/UsagePage.tsx',
      'screens/settings/WorktreesPage.tsx',
    ],
    [
      'components/Markdown.tsx',
      'components/visual/VisualCard.tsx',
      'screens/sessions/SubagentFan.tsx',
      'screens/sessions/TaskRow.tsx',
      'screens/sessions/TurnMenu.tsx',
      'screens/sessions/items.tsx',
      'screens/sessions/orchestration.tsx',
      'screens/sessions/panel.tsx',
      'screens/sessions/parts.tsx',
      'screens/sessions/shared.tsx',
    ],
    [
      'components/ProjectMonogram.tsx',
      'components/Sidebar.tsx',
      'screens/sessions/NewSession.tsx',
      'screens/sessions/SessionsScreen.tsx',
    ],
    ['screens/changes/CommitDetail.tsx', 'screens/changes/FileHistory.tsx'],
  ],
};

function importedFile(file: string, specifier: string, src: string): string | undefined {
  let base: string;
  if (specifier.startsWith('.')) base = resolve(dirname(file), specifier);
  else if (specifier.startsWith('@/') && src.endsWith('apps/web/src'))
    base = join(src, specifier.slice(2));
  else return undefined;
  const stem = base.replace(/\.(js|jsx|ts|tsx)$/, '');
  return [base, `${stem}.ts`, `${stem}.tsx`, join(stem, 'index.ts'), join(stem, 'index.tsx')].find(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
  );
}

// Strongly connected components of size > 1 over value imports (type-only imports cannot cycle at run time).
function importCycles(dir: string): string[][] {
  const src = join(ROOT, dir);
  const files = sourceFiles(src).filter((file) => /\.tsx?$/.test(file));
  const edges = new Map(
    files.map((file) => [
      file,
      moduleRefs(file)
        .filter((ref) => !ref.typeOnly)
        .map((ref) => importedFile(file, ref.specifier, src))
        .filter((target): target is string => target !== undefined),
    ]),
  );
  let next = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const cycles: string[][] = [];
  const visit = (v: string) => {
    index.set(v, next);
    low.set(v, next++);
    stack.push(v);
    onStack.add(v);
    for (const w of edges.get(v) ?? []) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
    }
    if (low.get(v) !== index.get(v)) return;
    const component: string[] = [];
    let w: string;
    do {
      w = stack.pop()!;
      onStack.delete(w);
      component.push(relative(src, w).split(sep).join('/'));
    } while (w !== v);
    if (component.length > 1) cycles.push(component.sort());
  };
  for (const file of files) if (!index.has(file)) visit(file);
  return cycles;
}

describe('import cycles', () => {
  it.each(Object.keys(KNOWN_CYCLES))('adds no import cycle inside %s', (dir) => {
    const known = KNOWN_CYCLES[dir]!;
    const added = importCycles(dir).filter(
      (cycle) => !known.some((allowed) => cycle.every((file) => allowed.includes(file))),
    );
    expect(added).toEqual([]);
  });
});
