import type { ProjectIntro } from '@pantheon/domain';

interface TreeCell {
  index: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

type Item = { index: number; area: number };

const sum = (row: readonly Item[]) => row.reduce((total, item) => total + item.area, 0);

function worst(row: readonly Item[], side: number): number {
  const s = sum(row);
  const max = Math.max(...row.map((item) => item.area));
  const min = Math.min(...row.map((item) => item.area));
  return Math.max((side * side * max) / (s * s), (s * s) / (side * side * min));
}

export function squarify(values: readonly number[], width: number, height: number): TreeCell[] {
  const total = values.reduce((all, value) => all + Math.max(0, value), 0);
  if (!total || width <= 0 || height <= 0) return [];
  const items = values
    .map((value, index) => ({ index, area: (value / total) * width * height }))
    .filter((item) => item.area > 0)
    .sort((a, b) => b.area - a.area);
  const cells: TreeCell[] = [];
  let x = 0;
  let y = 0;
  let w = width;
  let h = height;
  const lay = (row: readonly Item[]) => {
    const s = sum(row);
    if (w >= h) {
      const across = s / h;
      let at = y;
      for (const item of row) {
        cells.push({ index: item.index, x, y: at, w: across, h: item.area / across });
        at += item.area / across;
      }
      x += across;
      w -= across;
    } else {
      const down = s / w;
      let at = x;
      for (const item of row) {
        cells.push({ index: item.index, x: at, y, w: item.area / down, h: down });
        at += item.area / down;
      }
      y += down;
      h -= down;
    }
  };
  let row: Item[] = [];
  for (const item of items) {
    const side = Math.min(w, h);
    if (row.length && worst([...row, item], side) > worst(row, side)) {
      lay(row);
      row = [];
    }
    row.push(item);
  }
  lay(row);
  return cells;
}

const COMMIT_STEPS = [0, 1, 4, 10, 20] as const;

const commitStep = (commits: number): number =>
  COMMIT_STEPS.filter((min) => commits >= min).length - 1;

export const SHADES = [0, 18, 36, 56, 76] as const;
export const DARK_SHADE = 56;

export const commitShade = (commits: number): number => SHADES[commitStep(commits)]!;

export function stepRange(step: number): string {
  const min = COMMIT_STEPS[step]!;
  const next = COMMIT_STEPS[step + 1];
  if (next === undefined) return `${min}+`;
  return next - 1 === min ? String(min) : `${min}–${next - 1}`;
}

interface LanguagePart {
  name: string | null;
  lines: number;
  share: number;
}

export function languageParts(languages: ProjectIntro['languages']): LanguagePart[] {
  const total = languages.reduce((all, language) => all + language.lines, 0);
  if (!total) return [];
  const named = languages
    .filter((language) => language.name !== 'other' && language.lines > 0)
    .sort((a, b) => b.lines - a.lines);
  const other = languages.some((language) => language.name === 'other' && language.lines > 0);
  const kept = named.length + (other ? 1 : 0) > 5 ? named.slice(0, 4) : named;
  const rest = total - kept.reduce((all, language) => all + language.lines, 0);
  return [
    ...kept.map(({ name, lines }) => ({ name, lines, share: lines / total })),
    ...(rest > 0 ? [{ name: null, lines: rest, share: rest / total }] : []),
  ];
}

export function sourceText(source: string): string {
  if (source.startsWith('file:')) return source.slice('file:'.length);
  if (source.startsWith('commit:')) return source.slice('commit:'.length, 'commit:'.length + 7);
  return source;
}

export function cellLabel(path: string, width: number): string | null {
  const fits = (text: string) => text.length * 7.2 + 16 <= width;
  const tail = path.slice(path.lastIndexOf('/') + 1);
  return fits(path) ? path : fits(tail) ? tail : null;
}
