import { expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('../../apps/web/src', import.meta.url));

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return cssFiles(full);
    return entry.name.endsWith('.css') ? [full] : [];
  });
}

interface Rule {
  where: string;
  selector: string;
  atRules: string[];
  decls: { prop: string; value: string }[];
  body: string;
}

function parseRules(file: string, text: string): Rule[] {
  const css = text.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: Rule[] = [];
  const open: string[] = [];
  let start = 0;
  for (let i = 0; i < css.length; i++) {
    if (css[i] === '{') {
      open.push(css.slice(start, i).split(';').pop()!.trim());
      start = i + 1;
    } else if (css[i] === '}') {
      const body = css.slice(start, i);
      const selector = open.pop()!;
      if (body.trim())
        rules.push({
          where: `${path.relative(src, file)}: ${selector}`,
          selector,
          atRules: [...open],
          body,
          decls: body
            .split(';')
            .map((decl) => decl.trim())
            .filter((decl) => decl.includes(':'))
            .map((decl) => {
              const colon = decl.indexOf(':');
              return {
                prop: decl.slice(0, colon).trim(),
                value: decl
                  .slice(colon + 1)
                  .replace(/!important$/, '')
                  .trim(),
              };
            }),
        });
      start = i + 1;
    }
  }
  return rules;
}

const rules = cssFiles(src).flatMap((file) => parseRules(file, readFileSync(file, 'utf8')));

it('draws no shadows in any stylesheet', () => {
  const found = rules.flatMap((rule) =>
    rule.decls
      .filter(
        ({ prop, value }) =>
          (prop === 'box-shadow' && value !== 'none') || value.includes('drop-shadow('),
      )
      .map(({ prop, value }) => `${rule.where} { ${prop}: ${value} }`),
  );
  expect(found).toEqual([]);
});

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return tsxFiles(full);
    return entry.name.endsWith('.tsx') ? [full] : [];
  });
}

// Tailwind ring utilities draw with box-shadow too.
const tsxShadow =
  /boxShadow|drop-?shadow|<filter\b|(?<![\w-])(?:[\w-]+:)*(?:shadow|drop-shadow|ring)-[\w[\]/.-]+/gi;

it('draws no shadows from any component', () => {
  const found = tsxFiles(src).flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .flatMap((line, i) =>
        [...line.matchAll(tsxShadow)]
          // The Antigravity mark blurs its own colour fields; it casts no shadow.
          .filter(
            (m) => m[0] !== '<filter' || file !== path.join(src, 'components', 'BrandMark.tsx'),
          )
          // Turning Mermaid's own node shadow off names it.
          .filter((m) => m[0] !== 'dropShadow' || !line.includes("dropShadow: 'none'"))
          .map((m) => `${path.relative(src, file)}:${i + 1}: ${m[0]}`),
      ),
  );
  expect(found).toEqual([]);
});
