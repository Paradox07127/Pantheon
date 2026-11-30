#!/usr/bin/env node
// Production code under apps/ and packages/ carries no comments; decisions live in docs/adr/.
// node scripts/check-comments.mjs            fail when a file has more comments than the baseline, or the baseline is stale
// node scripts/check-comments.mjs --update   lower the baseline to the current counts (refuses any rise)
// node scripts/check-comments.mjs --list <file...>   print the comments of the files as JSON
// node scripts/check-comments.mjs --strip <file...>  delete the comments of the files in place
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { parse } from '@babel/parser';

const BASELINE = 'scripts/comment-baseline.json';
const SOURCE = /^(apps|packages)\/.*\.(ts|tsx|js|mjs|cjs|css)$/;
// Comments that a compiler, bundler or formatter reads.
const DIRECTIVE =
  /^\s*(@ts-|eslint|prettier-ignore|[#@]__PURE__|@vite-ignore|webpack|istanbul|[cv]8 ignore|\/ ?<reference|@jsx|@license|biome-ignore)/;

function emptyJsxContainers(node, out) {
  if (node?.type === 'JSXExpressionContainer' && node.expression.type === 'JSXEmptyExpression')
    out.push(node);
  for (const [key, value] of Object.entries(node ?? {}))
    if (
      value &&
      typeof value === 'object' &&
      !/^(loc|comments|leadingComments|trailingComments|innerComments|tokens|extra)$/.test(key)
    )
      for (const child of Array.isArray(value) ? value : [value])
        if (typeof child?.type === 'string') emptyJsxContainers(child, out);
  return out;
}

// start/end span the whole `{/* … */}` when the comment is the only thing in a JSX container.
function comments(file) {
  const src = fs.readFileSync(file, 'utf8');
  if (file.endsWith('.css'))
    return [...src.matchAll(/\/\*[\s\S]*?\*\//g)].map((m) => ({
      start: m.index,
      end: m.index + m[0].length,
      src,
    }));
  const plugins = [];
  if (file.endsWith('x')) plugins.push('jsx');
  if (/\.tsx?$/.test(file)) plugins.push('typescript');
  const ast = parse(src, { sourceType: 'module', errorRecovery: true, plugins });
  const containers = file.endsWith('x') ? emptyJsxContainers(ast.program, []) : [];
  return ast.comments
    .filter((c) => !DIRECTIVE.test(c.value))
    .map((c) => {
      const box = containers.find((n) => n.start <= c.start && c.end <= n.end);
      return {
        start: c.start,
        end: c.end,
        cut: box ? [box.start, box.end] : [c.start, c.end],
        src,
      };
    });
}

function lineOf(src, i) {
  return src.slice(0, i).split('\n').length;
}

function strip(file) {
  let src = fs.readFileSync(file, 'utf8');
  const cuts = comments(file).map((c) => c.cut ?? [c.start, c.end]);
  const unique = cuts.filter(([s], i) => cuts.findIndex(([t]) => t === s) === i);
  for (const [s, e] of unique.reverse()) {
    const ls = src.lastIndexOf('\n', s - 1) + 1;
    let le = src.indexOf('\n', e);
    if (le === -1) le = src.length;
    const ownLine = !src.slice(ls, s).trim() && !src.slice(e, le).trim();
    if (ownLine) src = src.slice(0, ls) + src.slice(Math.min(le + 1, src.length));
    else if (!src.slice(e, le).trim()) src = src.slice(0, s).trimEnd() + src.slice(e);
    else src = src.slice(0, s) + src.slice(e).replace(/^ (?=\S)/, src[s - 1] === ' ' ? '' : ' ');
  }
  fs.writeFileSync(file, src.replace(/\n{3,}/g, '\n\n').replace(/^\n+/, ''));
}

const [mode, ...args] = process.argv.slice(2);
if (mode === '--list') {
  const out = args.flatMap((f) =>
    comments(f).map((c) => ({
      id: `${f}:${lineOf(c.src, c.start)}`,
      file: f,
      line: lineOf(c.src, c.start),
      text: c.src.slice(c.start, c.end),
    })),
  );
  fs.writeFileSync(1, JSON.stringify(out, null, 1) + '\n');
  process.exit(0);
}
if (mode === '--strip') {
  for (const f of args) strip(f);
  process.exit(0);
}

const files = execFileSync('git', ['ls-files'], { encoding: 'utf8' })
  .split('\n')
  .filter((f) => SOURCE.test(f) && fs.existsSync(f));
const current = Object.fromEntries(
  files.map((f) => [f, comments(f).length]).filter(([, n]) => n > 0),
);
const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
const rose = Object.entries(current).filter(([f, n]) => n > (baseline[f] ?? 0));
const fell = Object.entries(baseline).filter(([f, n]) => (current[f] ?? 0) < n);

if (rose.length) {
  for (const [f, n] of rose) console.error(`${f}: ${n} comments, baseline ${baseline[f] ?? 0}`);
  console.error(
    'Production code takes no new comments. Put a decision in docs/adr/, a shortcut in an issue.',
  );
  process.exit(1);
}
if (mode === '--update') {
  const sorted = Object.fromEntries(Object.entries(current).sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(BASELINE, JSON.stringify(sorted, null, 2) + '\n');
  console.log(
    `baseline: ${Object.values(current).reduce((a, b) => a + b, 0)} comments in ${Object.keys(current).length} files`,
  );
  process.exit(0);
}
if (fell.length) {
  for (const [f, n] of fell) console.error(`${f}: ${current[f] ?? 0} comments, baseline ${n}`);
  console.error(
    'The baseline is stale. Run node scripts/check-comments.mjs --update and commit it.',
  );
  process.exit(1);
}
