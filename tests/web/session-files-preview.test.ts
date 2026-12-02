import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { HookHost, find, nodes, text } from './web-hook-host.js';
import { zh } from './i18n-setup.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { FilesPanel } from '@/screens/sessions/FilesPanel';
import { SandboxFrame } from '@/components/visual/SandboxFrame';
import { useBoard } from '@/data/board';

const hosts: HookHost<any>[] = [];
afterEach(() => {
  hosts.splice(0).forEach((h) => h.unmount());
  vi.unstubAllGlobals();
  useBoard.setState({ board: null });
});

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64');
const lists: Record<string, unknown> = {
  '': {
    entries: [
      { name: 'docs', kind: 'dir' },
      { name: 'chart.png', kind: 'file', size: 4 },
      { name: 'huge.png', kind: 'file', size: 9_000_000 },
      { name: 'logo.svg', kind: 'file', size: 40 },
      { name: 'page.html', kind: 'file', size: 30 },
      { name: 'report.pdf', kind: 'file', size: 9 },
    ],
    truncated: false,
  },
  docs: { entries: [{ name: 'notes.md', kind: 'file', size: 20 }], truncated: false },
};
const reads: Record<string, unknown> = {
  'chart.png': { path: 'chart.png', mime: 'image/png', data: png, size: 4, truncated: false },
  'huge.png': { path: 'huge.png', mime: 'image/png', size: 9_000_000, truncated: true },
  'logo.svg': { path: 'logo.svg', mime: 'image/svg+xml', data: svg, size: 40, truncated: false },
  'docs/notes.md': { path: 'docs/notes.md', text: '# Notes\n\nBody\n', size: 15, truncated: false },
  'page.html': { path: 'page.html', text: '<p>Hello</p>\n', size: 13, truncated: false },
  'report.pdf': {
    path: 'report.pdf',
    mime: 'application/pdf',
    data: Buffer.from('%PDF-1.7').toString('base64'),
    size: 8,
    truncated: false,
  },
};

const mount = (bridge: Record<string, unknown> = {}) => {
  const query = vi.fn(async (method: string, params: Record<string, string>) => ({
    ok: true,
    value: method === 'files.list' ? lists[params.path ?? ''] : reads[params.path!],
  }));
  vi.stubGlobal('window', {
    pantheon: { query, ...bridge },
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  const h = new HookHost(() => FilesPanel({ projectId: 'project-a', sessionId: 'session-a' }));
  hosts.push(h);
  h.render();
  return { h, query };
};
const row = (tree: ReactElement, name: string) =>
  find(tree, (n) => n.props.role === 'treeitem' && text(n) === name);
const open = async (h: HookHost<any>, ...names: string[]) => {
  await h.flush();
  for (const name of names) {
    row(h.value, name).props.onClick();
    await h.flush();
  }
};
const has = (tree: ReactElement, predicate: (n: ReactElement<any>) => boolean) =>
  nodes(tree).some(predicate);
const sourceToggle = (tree: ReactElement) =>
  find(tree, (n) => n.props['aria-label'] === zh('sessions.panel.files.source'));

describe('files panel previews', () => {
  it('shows an SVG through an image, never as markup in the page', async () => {
    const { h } = mount();
    await open(h, 'logo.svg');
    const image = find(h.value, (n) => n.type === 'img');
    expect(image.props.alt).toBe('logo.svg');
    expect(image.props.src).toBe(`data:image/svg+xml;base64,${svg}`);
    expect(has(h.value, (n) => n.props.dangerouslySetInnerHTML !== undefined)).toBe(false);
  });

  it('renders HTML in the sandboxed frame and switches to its source', async () => {
    const { h } = mount();
    await open(h, 'page.html');
    const frame = find(h.value, (n) => n.type === SandboxFrame);
    expect(frame.props.spec).toEqual({ html: '<p>Hello</p>\n' });
    expect(frame.props.network).toBe(false);
    sourceToggle(h.value).props.onClick();
    h.render();
    expect(has(h.value, (n) => n.type === SandboxFrame)).toBe(false);
    expect(text(h.value)).toContain('<p>Hello</p>');
  });
});
