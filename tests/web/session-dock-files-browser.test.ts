import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { WorkbenchSession } from '@pantheon/protocol';
import { HookHost, find, text } from './web-hook-host.js';
import { zh } from './i18n-setup.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { inspectorTabs } from '@/screens/sessions/inspector-model';
import { FilesPanel } from '@/screens/sessions/FilesPanel';

const worktree = {
  id: 'session-a',
  workspace_id: 'workspace-a',
  workspace_kind: 'linked_worktree',
} as WorkbenchSession;

const hosts: HookHost<any>[] = [];
afterEach(() => {
  hosts.splice(0).forEach((h) => h.unmount());
  vi.unstubAllGlobals();
});

const row = (tree: ReactElement, name: string) =>
  find(tree, (n) => n.props.role === 'treeitem' && text(n) === name);

describe('panel kinds of the session dock', () => {
  it('offers the files, trace and monitor panels, and the browser panel only beside a desktop browser', () => {
    vi.stubGlobal('window', {});
    expect(inspectorTabs(worktree)).toEqual([
      'changes',
      'checks',
      'plan',
      'files',
      'trace',
      'monitor',
    ]);
    vi.stubGlobal('window', { pantheon: { browserOpen: vi.fn() } });
    expect(inspectorTabs(worktree)).toEqual([
      'changes',
      'checks',
      'plan',
      'files',
      'browser',
      'trace',
      'monitor',
    ]);
  });
});

describe('files panel', () => {
  const lists: Record<string, unknown> = {
    '': {
      entries: [
        { name: 'src', kind: 'dir' },
        { name: 'logo.png', kind: 'file', size: 40 },
        { name: 'server.log', kind: 'file', size: 900000 },
      ],
      truncated: false,
    },
    src: { entries: [{ name: 'main.ts', kind: 'file', size: 30 }], truncated: false },
  };
  const reads: Record<string, unknown> = {
    'src/main.ts': {
      path: 'src/main.ts',
      text: 'const first = 1;\nconst second = 2;\n',
      size: 36,
      truncated: false,
    },
    'logo.png': { path: 'logo.png', binary: true, size: 40, truncated: false },
    'server.log': { path: 'server.log', text: 'started\n', size: 900000, truncated: true },
  };
  const mount = () => {
    const query = vi.fn(async (method: string, params: Record<string, string>) => ({
      ok: true,
      value: method === 'files.list' ? lists[params.path ?? ''] : reads[params.path!],
    }));
    vi.stubGlobal('window', {
      pantheon: { query },
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    const h = new HookHost(() => FilesPanel({ projectId: 'project-a', sessionId: 'session-a' }));
    hosts.push(h);
    h.render();
    return { h, query };
  };
  it('shows a file read below the tree, numbered, binary or cut short', async () => {
    const { h, query } = mount();
    await h.flush();
    row(h.value, 'src').props.onClick();
    await h.flush();
    row(h.value, 'main.ts').props.onClick();
    await h.flush();
    expect(query.mock.calls.at(-1)).toEqual([
      'files.read',
      { project_id: 'project-a', session_id: 'session-a', path: 'src/main.ts' },
    ]);
    expect(row(h.value, 'main.ts').props['aria-selected']).toBe(true);
    const lines = find(h.value, (n) => n.props.className === 'ftr-code');
    expect(text(lines)).toBe('1const first = 1;2const second = 2;');

    row(h.value, 'logo.png').props.onClick();
    await h.flush();
    expect(text(find(h.value, (n) => n.props.className === 'ftr-view'))).toContain(
      zh('sessions.panel.files.binary'),
    );

    row(h.value, 'server.log').props.onClick();
    await h.flush();
    expect(text(find(h.value, (n) => n.props.className === 'ftr-view'))).toBe(
      `1started${zh('sessions.panel.files.truncated')}`,
    );
  });
});
