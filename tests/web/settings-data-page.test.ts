import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import { find, mount, named, nodes, text, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
import { DataPage } from '@/screens/settings/DataPage';
import { Row, Section } from '@/screens/settings/parts';

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const bridge = (dir: string) => ({
  daemon: vi.fn(async () => ({ ok: true as const, value: { data_dir: dir } })),
  revealPath: vi.fn(async () => ({ ok: true as const, value: null })),
});
const sections = (tree: unknown) => nodes(tree as never).filter((n) => n.type === Section);
const rows = (tree: unknown) => nodes(tree as never).filter((n) => n.type === Row);
const button = (tree: unknown) =>
  find(tree as never, (n) => n.type === 'button') as ReactElement<any>;

describe('data settings page', () => {
  it('shows the data folder as one named row with its path and a reveal button', async () => {
    const desk = bridge('/data/pantheon');
    vi.stubGlobal('window', { pantheon: desk });
    const h = mount(() => DataPage());
    await h.flush();
    const folder = find(h.value, (n) => n.props['data-setting-id'] === 'data.folder');
    expect(folder.props.className).toBe('ps-row');
    expect(text(find(folder, (n) => n.props.className === 'ps-row-nm'))).toBe(
      `${zh('settings.data.title')}/data/pantheon`,
    );
    const path = find(folder, (n) => text(n) === '/data/pantheon' && n.type === 'span');
    expect(path.props.className).toContain('dp-path');
    // The folder group has no caption over it.
    expect(sections(h.value).map((s) => s.props.title)).not.toContain(zh('settings.data.title'));

    const reveal = button(folder);
    expect(nodes(reveal).some((n) => typeof n.type !== 'string')).toBe(true);
    reveal.props.onClick();
    expect(desk.revealPath).toHaveBeenCalledWith('/data/pantheon');
  });

  /** The diagnostics section, mounted on its own as the page draws it. */
  const mountDiagnostics = () => {
    const part = named(mount(() => DataPage()).value, 'Diagnostics');
    return mount(() => (part.type as () => ReactNode)());
  };
  const diagnostics = (tree: unknown) =>
    sections(tree).find((s) => s.props.title === zh('settings.data.diagnostics'))!;

  it('exports the diagnostic log through the desktop app, and a cancelled dialog leaves no error', async () => {
    const desk = {
      ...bridge('/d'),
      exportDiagnostics: vi.fn(async () => ({ ok: true as const, value: null })),
    };
    vi.stubGlobal('window', { pantheon: desk });
    const h = mountDiagnostics();
    const [log] = rows(diagnostics(h.value));
    expect(button(log).props.disabled).toBe(false);
    button(log).props.onClick();
    await h.flush();
    expect(desk.exportDiagnostics).toHaveBeenCalledTimes(1);
    expect(nodes(diagnostics(h.value)).some((n) => n.props.role === 'alert')).toBe(false);
  });
});
