import { useSyncExternalStore } from 'react';

export const LAYOUT_KEY = 'pantheon.layout.v1';
export const APPEARANCE_KEY = 'pantheon.appearance.v1';

export const SIDEBAR = { min: 200, max: 420, initial: 248, fold: 140, rail: 48 } as const;
export const INSPECTOR = { min: 320, max: 640, initial: 400, fold: 240 } as const;
export const PANEL_WIDTHS_KEY = 'pantheon.panel-widths';
export const TERMINAL_HEIGHT_KEY = 'pantheon.terminal-height';
export const THREAD_MIN = 360;

interface SidebarLayout {
  collapsed: boolean;
  width: number;
}

export interface Layout {
  sidebar: SidebarLayout;
  inspector: number;
  collapse_sidebar_at_start: boolean;
}

export const DEFAULT_LAYOUT: Layout = {
  sidebar: { collapsed: false, width: SIDEBAR.initial },
  inspector: INSPECTOR.initial,
  collapse_sidebar_at_start: false,
};

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

export function clampSidebarWidth(n: number): number {
  return Number.isFinite(n) ? clamp(n, SIDEBAR.min, SIDEBAR.max) : SIDEBAR.initial;
}

function sidebarOf(value: unknown): SidebarLayout {
  const v = value as { collapsed?: unknown; width?: unknown } | null | undefined;
  return {
    collapsed: v?.collapsed === true,
    width: typeof v?.width === 'number' ? clampSidebarWidth(v.width) : SIDEBAR.initial,
  };
}

const parse = (raw: string | null): unknown => {
  try {
    return JSON.parse(raw ?? 'null');
  } catch {
    return null;
  }
};

export function readLayout(raw: string | null): Layout {
  const value = parse(raw) as {
    sidebar?: unknown;
    inspector?: unknown;
    collapse_sidebar_at_start?: unknown;
  } | null;
  if (!value || typeof value !== 'object') return DEFAULT_LAYOUT;
  return {
    sidebar: sidebarOf(value.sidebar),
    inspector:
      typeof value.inspector === 'number' && Number.isFinite(value.inspector)
        ? clamp(value.inspector, INSPECTOR.min, INSPECTOR.max)
        : INSPECTOR.initial,
    collapse_sidebar_at_start: value.collapse_sidebar_at_start === true,
  };
}

export function sidebarDrag(width: number, now: SidebarLayout): SidebarLayout {
  return width < SIDEBAR.fold
    ? { collapsed: true, width: now.width }
    : { collapsed: false, width: clampSidebarWidth(width) };
}

function inspectorMax(main: number): number {
  return Math.max(INSPECTOR.min, Math.min(INSPECTOR.max, Math.floor(main / 2), main - THREAD_MIN));
}

export function inspectorWidth(main: number, stored: number): number {
  return clamp(stored, INSPECTOR.min, inspectorMax(main));
}

export function inspectorIsSheet(main: number): boolean {
  return main - INSPECTOR.initial < THREAD_MIN;
}

function loadLayout(): Layout {
  try {
    const stored = readLayout(localStorage.getItem(LAYOUT_KEY));
    return stored.collapse_sidebar_at_start
      ? { ...stored, sidebar: { ...stored.sidebar, collapsed: true } }
      : stored;
  } catch {
    return DEFAULT_LAYOUT;
  }
}

let layout = loadLayout();
let folds = 0;
let sizeChanges = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const changed = () => listeners.forEach((listener) => listener());

export const getLayout = () => layout;

export function setLayout(patch: Partial<Layout> | ((now: Layout) => Partial<Layout>)) {
  layout = { ...layout, ...(typeof patch === 'function' ? patch(layout) : patch) };
  changed();
}

export function saveLayout() {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
  } catch {}
}

export function resetLayout() {
  layout = { ...DEFAULT_LAYOUT, collapse_sidebar_at_start: layout.collapse_sidebar_at_start };
  sizeChanges++;
  changed();
  saveLayout();
  try {
    localStorage.removeItem(PANEL_WIDTHS_KEY);
    localStorage.removeItem(TERMINAL_HEIGHT_KEY);
  } catch {}
}

export function foldAll() {
  layout = { ...layout, sidebar: { ...layout.sidebar, collapsed: true } };
  folds++;
  changed();
  saveLayout();
}

export function useLayout(): Layout {
  return useSyncExternalStore(subscribe, getLayout, getLayout);
}

export function useFolds(): number {
  const read = () => folds;
  return useSyncExternalStore(subscribe, read, read);
}

export function useSizeChanges(): number {
  const read = () => sizeChanges;
  return useSyncExternalStore(subscribe, read, read);
}

export type Density = 'standard' | 'compact';
export type InspectorOpening = 'auto' | 'always' | 'never';
export type LineHeight = 'compact' | 'standard' | 'relaxed';
export type ReadingWidth = 680 | 760 | 960 | 'none';

export const TEXT_SIZE = { min: 11, max: 20, initial: 13 } as const;
export const TEXT_PRESETS = { small: 12, standard: 13, large: 15 } as const;
const LINE_HEIGHTS: readonly LineHeight[] = ['compact', 'standard', 'relaxed'];
export const READING_WIDTHS: readonly ReadingWidth[] = [680, 760, 960, 'none'];

const sizeIn = (value: unknown, range: { min: number; max: number }): value is number =>
  Number.isInteger(value) && (value as number) >= range.min && (value as number) <= range.max;

export interface Appearance {
  density: Density;
  inspector: InspectorOpening;
  chat_font: number;
  line_height: LineHeight;
  reading_width: ReadingWidth;
}

export const DEFAULT_APPEARANCE: Appearance = {
  density: 'standard',
  inspector: 'never',
  chat_font: TEXT_SIZE.initial,
  line_height: 'standard',
  reading_width: 760,
};

export function readAppearance(raw: string | null): Appearance {
  const value = parse(raw) as {
    density?: unknown;
    inspector?: unknown;
    chat_font?: unknown;
    line_height?: unknown;
    reading_width?: unknown;
  } | null;
  const size = value?.chat_font;
  return {
    density: value?.density === 'compact' ? 'compact' : 'standard',
    inspector:
      value?.inspector === 'always' || value?.inspector === 'auto' ? value.inspector : 'never',
    chat_font: sizeIn(size, TEXT_SIZE) ? size : TEXT_SIZE.initial,
    line_height: LINE_HEIGHTS.find((height) => height === value?.line_height) ?? 'standard',
    reading_width: READING_WIDTHS.find((width) => width === value?.reading_width) ?? 760,
  };
}

const LINE_GAPS: Record<LineHeight, string> = { compact: '-2px', standard: '0px', relaxed: '4px' };

export function applyText(
  appearance: Appearance,
  style: { setProperty(name: string, value: string): void },
) {
  style.setProperty('--fs-ui', `${appearance.chat_font}px`);
  style.setProperty('--lh-add', LINE_GAPS[appearance.line_height]);
}

function loadAppearance(): Appearance {
  try {
    return readAppearance(localStorage.getItem(APPEARANCE_KEY));
  } catch {
    return DEFAULT_APPEARANCE;
  }
}

let appearance = loadAppearance();
export const getAppearance = () => appearance;

export function setAppearance(patch: Partial<Appearance>) {
  appearance = { ...appearance, ...patch };
  changed();
  try {
    localStorage.setItem(APPEARANCE_KEY, JSON.stringify(appearance));
  } catch {}
}

export function useAppearance(): Appearance {
  return useSyncExternalStore(subscribe, getAppearance, getAppearance);
}

export const LOOK_KEY = 'pantheon.look.v1';

export const CODE_SIZE = { min: 10, max: 24, initial: 12 } as const;
export type CodeFamily = 'bundled' | 'system' | 'custom';
export type UiFamily = 'default' | 'mono' | 'custom';
export type Motion = 'system' | 'reduced' | 'full';
export type Transcript = 'folded' | 'open-failed' | 'expanded';
export type SendKey = 'enter' | 'meta-enter';

export interface Look {
  colorblind: boolean;
  code_font: number;
  code_family: CodeFamily;
  code_font_name: string;
  ui_family: UiFamily;
  ui_font_name: string;
  motion: Motion;
  transcript: Transcript;
  send_key: SendKey;
}

export const DEFAULT_LOOK: Look = {
  colorblind: false,
  code_font: CODE_SIZE.initial,
  code_family: 'bundled',
  code_font_name: '',
  ui_family: 'default',
  ui_font_name: '',
  motion: 'system',
  transcript: 'folded',
  send_key: 'enter',
};

export function readLook(raw: string | null): Look {
  const value = parse(raw) as {
    colorblind?: unknown;
    code_font?: unknown;
    code_family?: unknown;
    code_font_name?: unknown;
    ui_family?: unknown;
    ui_font_name?: unknown;
    motion?: unknown;
    transcript?: unknown;
    send_key?: unknown;
  } | null;
  return {
    colorblind: value?.colorblind === true,
    code_font: sizeIn(value?.code_font, CODE_SIZE) ? value.code_font : CODE_SIZE.initial,
    code_family:
      value?.code_family === 'system' || value?.code_family === 'custom'
        ? value.code_family
        : 'bundled',
    code_font_name: typeof value?.code_font_name === 'string' ? value.code_font_name : '',
    ui_family:
      value?.ui_family === 'mono' || value?.ui_family === 'custom' ? value.ui_family : 'default',
    ui_font_name: typeof value?.ui_font_name === 'string' ? value.ui_font_name : '',
    motion: value?.motion === 'reduced' || value?.motion === 'full' ? value.motion : 'system',
    transcript:
      value?.transcript === 'expanded' || value?.transcript === 'open-failed'
        ? value.transcript
        : 'folded',
    send_key: value?.send_key === 'meta-enter' ? 'meta-enter' : 'enter',
  };
}

interface LookTarget {
  dataset: Record<string, string | undefined>;
  style: { setProperty(name: string, value: string): void; removeProperty(name: string): unknown };
}

const namedFont = (name: string, generic: string) =>
  name.trim() === '' ? null : `"${name.trim().replace(/["\\]/g, '\\$&')}", ${generic}`;

export function applyLook(look: Look, { dataset, style }: LookTarget, systemReduced: boolean) {
  dataset.palette = look.colorblind ? 'colorblind' : 'standard';
  dataset.codeFamily = look.code_family;
  dataset.uiFamily = look.ui_family;
  dataset.motion = look.motion !== 'system' ? look.motion : systemReduced ? 'reduced' : 'full';
  const properties = {
    '--fs-code': `${look.code_font}px`,
    '--font-mono':
      look.code_family === 'custom' ? namedFont(look.code_font_name, 'monospace') : null,
    '--font-sans': look.ui_family === 'custom' ? namedFont(look.ui_font_name, 'sans-serif') : null,
  };
  for (const [name, value] of Object.entries(properties))
    if (value === null) style.removeProperty(name);
    else style.setProperty(name, value);
}

function loadLook(): Look {
  try {
    return readLook(localStorage.getItem(LOOK_KEY));
  } catch {
    return DEFAULT_LOOK;
  }
}

let look = loadLook();
export const getLook = () => look;

export function setLook(patch: Partial<Look>) {
  look = { ...look, ...patch };
  changed();
  try {
    localStorage.setItem(LOOK_KEY, JSON.stringify(look));
  } catch {}
}

export function toggleTranscript() {
  setLook({ transcript: look.transcript === 'expanded' ? 'folded' : 'expanded' });
}

export function useLook(): Look {
  return useSyncExternalStore(subscribe, getLook, getLook);
}

export const ACCENT_KEY = 'pantheon.accent.v1';

export type Accent =
  'default' | 'system' | 'bronze' | 'lapis' | 'terracotta' | 'verdigris' | 'porphyry';
export const ACCENTS: readonly Accent[] = [
  'default',
  'system',
  'bronze',
  'lapis',
  'terracotta',
  'verdigris',
  'porphyry',
];

export function readAccent(raw: string | null): Accent {
  const value = parse(raw) as { accent?: unknown } | null;
  return ACCENTS.find((accent) => accent === value?.accent) ?? 'default';
}

let systemAccent: string | null = null;
export const getSystemAccent = () => systemAccent;

const luminance = (channels: number[]): number => {
  const [r, g, b] = channels.map((value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const DARK_TEXT = [20, 20, 19];

export function onInk(colour: string): string {
  const fill = luminance([1, 3, 5].map((at) => parseInt(colour.slice(at, at + 2), 16))) + 0.05;
  return 1.05 / fill >= 3 ? 'rgb(255 255 255)' : `rgb(${DARK_TEXT.join(' ')})`;
}

export function accentCss(accent: Accent, system: string | null = systemAccent): string | null {
  if (accent === 'default' || (accent === 'system' && system === null)) return null;
  const colour = accent === 'system' ? system! : `var(--accent-${accent})`;
  const text = accent === 'system' ? onInk(system!) : 'var(--on-accent)';
  return `:root:root:root:root{--ink:${colour};--ac:${colour};--ac2:${colour};--focus-ring:${colour};--on-ink:${text};}`;
}

function applyAccent(accent: Accent, doc: Document = document) {
  const css = accentCss(accent);
  let style = doc.getElementById('pt-accent');
  if (css === null) {
    style?.remove();
    return;
  }
  if (!style) {
    style = doc.createElement('style');
    style.id = 'pt-accent';
    doc.head.append(style);
  }
  style.textContent = css;
}

function loadAccent(): Accent {
  try {
    return readAccent(localStorage.getItem(ACCENT_KEY));
  } catch {
    return 'default';
  }
}

let accent = loadAccent();
export const getAccent = () => accent;

export function setAccent(next: Accent) {
  accent = next;
  changed();
  applyAccent(next);
  try {
    localStorage.setItem(ACCENT_KEY, JSON.stringify({ accent: next, css: accentCss(next) }));
  } catch {}
}

export function useAccent(): Accent {
  return useSyncExternalStore(subscribe, getAccent, getAccent);
}

export function setSystemAccent(colour: string | null) {
  systemAccent = colour;
  changed();
  if (accent === 'system') setAccent('system');
}

export function watchSystemAccent(): () => void {
  const bridge = window.pantheon;
  if (!bridge) return () => {};
  void bridge.systemAccent().then(setSystemAccent);
  return bridge.onSystemAccent(setSystemAccent);
}

export function useSystemAccent(): string | null {
  return useSyncExternalStore(subscribe, getSystemAccent, getSystemAccent);
}

if (typeof window !== 'undefined')
  window.addEventListener('storage', (e) => {
    if (e.key === LAYOUT_KEY) layout = readLayout(e.newValue);
    else if (e.key === APPEARANCE_KEY) appearance = readAppearance(e.newValue);
    else if (e.key === LOOK_KEY) look = readLook(e.newValue);
    else if (e.key === ACCENT_KEY) {
      accent = readAccent(e.newValue);
      applyAccent(accent);
    } else if (e.key === PANEL_WIDTHS_KEY || e.key === TERMINAL_HEIGHT_KEY) sizeChanges++;
    else return;
    changed();
  });
