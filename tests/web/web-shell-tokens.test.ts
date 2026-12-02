import { it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('../../apps/web/src', import.meta.url));
const css = readFileSync(path.join(src, 'index.css'), 'utf8');

// The theme token block is the one that sets color-scheme.
function tokenBlock(selector: string): string {
  const block = css.match(new RegExp(`^${selector}\\s*\\{[^}]*color-scheme[^}]*\\}`, 'm'));
  if (!block) throw new Error(`no token block for ${selector}`);
  return block[0];
}

function declaredNames(block: string): string[] {
  return [...block.matchAll(/(--[\w-]+|color-scheme)\s*:/g)].map((m) => m[1]!).sort();
}

const themeTokens = [
  ...['--bg', '--rail', '--sf', '--sf2', '--sf3', '--band', '--code', '--bd', '--bd2'],
  ...['--tx', '--tx2', '--mu', '--ink', '--on-ink', '--ac', '--ac-bg', '--ac2'],
  ...['--run', '--wait', '--wait-bg', '--ready', '--ok', '--ok-bg', '--bad', '--bad-bg', '--idle'],
  ...['--unk', '--unk-bg', '--chk', '--chk-bg', '--chg', '--chg-bg', '--rt-claude', '--rt-codex'],
  ...['--e-done', '--e-act', '--e-pend', '--e-str', '--term', '--term-tx'],
  ...['--glass', '--glass-2', '--glass-bd', '--ov', '--bd-ov', '--bd-top', '--dot'],
  ...['--tint-a', '--tint-b', '--focus-ring', '--rt-agy', '--rt-grok', '--rt-dsh', '--rt-muse'],
  ...['opencode', 'cursor', 'copilot', 'gemini', 'kilo', 'cline', 'qwen', 'kimi', 'goose'].map(
    (runtime) => `--rt-${runtime}`,
  ),
  ...['openhands', 'kiro', 'junie', 'devin', 'vibe', 'hermes', 'codebuddy', 'qoder'].map(
    (runtime) => `--rt-${runtime}`,
  ),
  ...[1, 2, 3, 4, 5, 6].map((n) => `--series-${n}`),
  ...['--cb-run', '--cb-wait', '--cb-ok', '--cb-bad', '--bd-hover'],
  ...['--track', '--sel', '--faint', '--bd3', '--add', '--del'],
  ...['bronze', 'lapis', 'terracotta', 'verdigris', 'porphyry'].map((name) => `--accent-${name}`),
  '--on-accent',
  ...['travertine', 'black', 'white', 'dusk', 'terracotta', 'lapis'].map(
    (name) => `--icon-${name}`,
  ),
  'color-scheme',
];

it('defines the same 100 theme variables plus color-scheme for light and dark', () => {
  const light = declaredNames(tokenBlock(':root'));
  const dark = declaredNames(tokenBlock('\\.dark'));
  expect(new Set(light).size).toBe(light.length);
  expect(light.filter((name) => name.startsWith('--'))).toHaveLength(100);
  expect(light).toEqual(themeTokens.toSorted());
  expect(light).toContain('color-scheme');
  expect(light).toContain('--focus-ring');
  expect(light).not.toContain('--ring');
  expect(dark).toEqual(light);
});

it('keeps hex colors out of the renderer source except in the two token blocks', () => {
  // Vendor marks keep the vendors' own colours.
  const files = readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => file !== path.join(src, 'components', 'BrandMark.tsx'));
  const found: string[] = [];
  for (const file of files) {
    let text = readFileSync(file, 'utf8');
    if (file === path.join(src, 'index.css'))
      text = text.replace(tokenBlock(':root'), '').replace(tokenBlock('\\.dark'), '');
    for (const m of text.matchAll(/#[0-9a-fA-F]{3,8}\b/g))
      found.push(`${path.relative(src, file)}: ${m[0]}`);
  }
  expect(found).toEqual([]);
});
