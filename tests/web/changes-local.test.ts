import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { RepoWorkingDiff } from '@pantheon/protocol';
import { AlertDialog } from '../../apps/web/node_modules/@base-ui/react/alert-dialog';
import { find, mount, text, unmountAll, type HookHost } from './web-hook-host.js';

const mock = vi.hoisted(() => ({ board: {} as any, shell: {} as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector(mock.shell), {
    getState: () => mock.shell,
    setState: (patch: object) => Object.assign(mock.shell, patch),
  }),
  resolveTheme: () => 'light',
}));
// The working diff read, landed with what the test sets.
const local = vi.hoisted(() => ({
  state: null as unknown,
  useRepoWorkingDiff: vi.fn(),
}));
vi.mock('@/data/repo-local', async (actual) => ({
  ...(await actual<object>()),
  useRepoWorkingDiff: local.useRepoWorkingDiff,
}));
vi.mock('@/data/commands', () => ({ runCommand: vi.fn() }));
vi.mock('@/components/Toast', async (actual) => ({
  ...(await actual<object>()),
  toast: vi.fn(() => 'undo-toast'),
  holdToastAction: vi.fn(),
}));
import { holdToastAction, toast } from '@/components/Toast';
import { runCommand } from '@/data/commands';
import { LocalChanges } from '@/screens/changes/LocalChanges';
import { zh, zhf } from './i18n-setup.js';

const HEADER = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
];
const PATCH = [
  ...HEADER,
  '@@ -1,3 +1,3 @@',
  ' one',
  '-two',
  '+TWO',
  ' three',
  'diff --git a/notes.md b/notes.md',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/notes.md',
  '@@ -0,0 +1 @@',
  '+note',
  '',
].join('\n');

const working = (over: Partial<RepoWorkingDiff> = {}): RepoWorkingDiff => ({
  head_sha: 'a'.repeat(40),
  branch: 'main',
  upstream: { name: 'origin/main', ahead: 2, behind: 1 },
  files: [
    { path: 'src/app.ts', status: 'modified', additions: 1, deletions: 1 },
    { path: 'notes.md', status: 'untracked', additions: 1, deletions: 0 },
  ],
  patch: PATCH,
  truncated: false,
  ...over,
});
const landed = (read: RepoWorkingDiff | null, error: string | null = null) => ({
  read,
  error,
  loading: false,
  stale: false,
  unavailable: false,
  reload: vi.fn(),
});

beforeEach(() => {
  local.state = landed(working());
  local.useRepoWorkingDiff.mockReset();
  local.useRepoWorkingDiff.mockImplementation(() => local.state);
  vi.mocked(runCommand).mockReset();
  vi.mocked(runCommand).mockResolvedValue({ ok: true, value: {} });
  vi.mocked(toast).mockClear();
  vi.mocked(holdToastAction).mockClear();
  mock.board = { board: null, reads: {}, events: [], status: { state: 'live' }, resync: 0 };
  mock.shell = { openSession: vi.fn(), lastDiscard: {} };
});
afterEach(() => unmountAll());

type Host = HookHost<any>;
const screen = () => mount(() => LocalChanges({ projectId: 'alpha' }));
const labelled = (h: Host, label: string) =>
  find(h.value as ReactNode, (n) => n.props['aria-label'] === label);
const button = (h: Host, name: string) =>
  find(h.value as ReactNode, (n) => n.type === 'button' && text(n.props.children) === name);
const commitButton = (h: Host) => button(h, zh('changes.local.commit'));
const includeBox = (h: Host, path: string) => labelled(h, zhf('changes.local.include', { path }));
const discardButton = (h: Host, path: string) =>
  labelled(h, zhf('changes.local.discard', { path }));
const dialog = (h: Host) => find(h.value as ReactNode, (n) => n.type === AlertDialog.Root);
const confirmButton = (h: Host) => button(h, zh('changes.local.confirmDiscard'));
const typeMessage = (h: Host, value: string) => {
  labelled(h, zh('changes.local.message')).props.onChange({ target: { value } });
  h.render();
};
const lastToast = () => vi.mocked(toast).mock.calls.at(-1)![0];

describe('the local changes tab', () => {
  it('commits exactly the ticked files with the message, then clears both', async () => {
    vi.mocked(runCommand).mockResolvedValue({ ok: true, value: { sha: 'abcdef1234567890' } });
    const h = screen();
    expect(commitButton(h).props.disabled).toBe(true);
    includeBox(h, 'src/app.ts').props.onClick();
    h.render();
    expect(includeBox(h, 'src/app.ts').props['aria-checked']).toBe(true);
    expect(includeBox(h, 'notes.md').props['aria-checked']).toBe(false);
    typeMessage(h, 'Fix the title');
    commitButton(h).props.onClick();
    await h.flush();
    expect(runCommand).toHaveBeenCalledWith(
      'repo.commit',
      { project_id: 'alpha', paths: ['src/app.ts'], message: 'Fix the title' },
      null,
    );
    expect(lastToast().title).toBe(zhf('changes.local.committed', { sha: 'abcdef1' }));
    expect(labelled(h, zh('changes.local.message')).props.value).toBe('');
    expect(includeBox(h, 'src/app.ts').props['aria-checked']).toBe(false);
  });

  it('discards a whole file only after the confirmation, and its toast undoes it', async () => {
    vi.mocked(runCommand).mockResolvedValue({ ok: true, value: { undo_id: 'undo-1' } });
    const h = screen();
    expect(dialog(h).props.open).toBe(false);
    discardButton(h, 'notes.md').props.onClick();
    h.render();
    expect(runCommand).not.toHaveBeenCalled();
    expect(dialog(h).props.open).toBe(true);
    expect(text(dialog(h))).toContain(zhf('changes.local.confirmFile', { path: 'notes.md' }));
    confirmButton(h).props.onClick();
    await h.flush();
    expect(runCommand).toHaveBeenCalledWith(
      'repo.discard',
      { project_id: 'alpha', paths: ['notes.md'] },
      null,
    );
    const shown = lastToast();
    expect(shown.title).toBe(zhf('changes.local.discarded', { path: 'notes.md' }));
    expect(shown.action?.label).toBe(zh('changes.local.undo'));
    vi.mocked(runCommand).mockResolvedValue({ ok: true, value: {} });
    shown.action!.run();
    await h.flush();
    expect(runCommand).toHaveBeenLastCalledWith(
      'repo.discard_undo',
      { project_id: 'alpha', undo_id: 'undo-1' },
      null,
    );
  });

  it('discards the picked lines of a modified file as a reverse patch', async () => {
    vi.mocked(runCommand).mockResolvedValue({ ok: true, value: { undo_id: 'undo-3' } });
    const h = screen();
    labelled(h, zhf('changes.local.pickAdded', { line: 2 })).props.onClick();
    h.render();
    button(h, zh('changes.local.discardLines')).props.onClick();
    h.render();
    expect(text(dialog(h))).toContain(zhf('changes.local.confirmLines', { count: 1 }));
    confirmButton(h).props.onClick();
    await h.flush();
    expect(runCommand).toHaveBeenCalledWith(
      'repo.discard_patch',
      {
        project_id: 'alpha',
        patch: `${[...HEADER, '@@ -1,2 +1,3 @@', ' one', '+TWO', ' three'].join('\n')}\n`,
      },
      null,
    );
  });
});
