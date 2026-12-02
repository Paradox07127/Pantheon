import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeResult, StaleWorkspaces } from '@pantheon/protocol';
import {
  HookHost,
  deferred,
  find,
  mount as host,
  nodes,
  text,
  unmountAll,
} from './web-hook-host.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
const toasts = vi.hoisted(() => [] as { title: string }[]);
vi.mock('@/components/Toast', async (actual) => ({
  ...(await actual<object>()),
  toast: (options: { title: string }) => {
    toasts.push(options);
    return '';
  },
}));
import { useBoard } from '@/data/board';
import { copyPathProblem, worktreeRequest } from '@/data/worktree-setup';
import { WorktreesPage } from '@/screens/settings/WorktreesPage';
import { t } from '@/i18n';
import { zh } from './i18n-setup.js';

type Command = { type: string; input: Record<string, unknown>; expected_revision: number | null };
type Project = Parameters<typeof WorktreesPage>[0]['project'];

const GB = 2 ** 30;
let made = 0;
let project: Project;

const bridge = {
  commands: [] as Command[],
  answers: [] as (BridgeResult<unknown> | Promise<BridgeResult<unknown>>)[],
  queries: [] as { method: string; input: unknown }[],
  stale: { count: 3, size_bytes: 1.2 * GB, worktree_root: '/data/Pantheon Workspaces' } as
    StaleWorkspaces | undefined,
  async query(method: string, input: unknown): Promise<BridgeResult<unknown>> {
    bridge.queries.push({ method, input });
    if (method === 'workspace.stale' && bridge.stale) return { ok: true, value: bridge.stale };
    return { ok: false, error: { code: 'unknown_route', message: 'none' } };
  },
  async command(command: Command): Promise<BridgeResult<unknown>> {
    bridge.commands.push(command);
    return (await bridge.answers.shift()) ?? { ok: true, value: { revision: 2 } };
  },
  async revealPath(): Promise<BridgeResult<null>> {
    return { ok: true, value: null };
  },
};
const sent = () =>
  bridge.commands.map(({ type, input, expected_revision }) => ({ type, input, expected_revision }));
const staleReads = () => bridge.queries.filter((q) => q.method === 'workspace.stale').length;

const say = (id: string) => zh(`settings.worktreeSetup.${id}`);
const [command, newPath, addPath] = [say('command'), say('newPath'), say('addPath')];

async function mount(start: Project) {
  const shown = { project: start };
  const h = host(() => WorktreesPage({ project: shown.project }));
  await h.flush();
  return { h, shown };
}
const tree = (h: HookHost<any>) => h.value as never;
const byLabel = (h: HookHost<any>, label: string) =>
  find(tree(h), (n) => n.props['aria-label'] === label);
const hasLabel = (h: HookHost<any>, label: string) =>
  nodes(tree(h)).some((n) => n.props['aria-label'] === label);
const cleanupButton = (h: HookHost<any>) =>
  find(tree(h), (n) => n.type === 'button' && text(n) === say('prune'));
const confirmButton = (h: HookHost<any>) =>
  find(tree(h), (n) => n.type === 'button' && text(n) === say('pruneConfirm'));

beforeEach(() => {
  project = {
    id: `beta-${++made}`,
    revision: 1,
    name: 'Beta app',
    roots: ['/work/beta'],
    worktree: {
      copy_paths: ['.env', '.env.local'],
      command: { argv: ['pnpm', 'install', '--frozen-lockfile'], timeout_ms: 60000 },
    },
  };
  bridge.commands = [];
  bridge.answers = [];
  bridge.queries = [];
  bridge.stale = { count: 3, size_bytes: 1.2 * GB, worktree_root: '/data/Pantheon Workspaces' };
  toasts.length = 0;
  vi.stubGlobal('window', { pantheon: bridge });
  useBoard.setState({
    board: { cursor: 1, projects: [project], sessions: [] },
    status: { state: 'live' },
  } as never);
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useBoard.setState({ board: null });
});

describe('copied path checks', () => {
  it('refuses empty, repeated, absolute and parent paths', () => {
    expect(copyPathProblem('', ['.env'])).toBe('empty');
    expect(copyPathProblem('.env', ['.env'])).toBe('duplicate');
    expect(copyPathProblem('/etc/hosts', [])).toBe('absolute');
    expect(copyPathProblem('config/../../secret', [])).toBe('parent');
    expect(copyPathProblem('config/local.json', ['.env'])).toBeNull();
  });

  it('adds the typed path on enter, keeping the command', async () => {
    const { h } = await mount(project);
    byLabel(h, addPath).props.onClick();
    h.render();
    byLabel(h, newPath).props.onChange({ target: { value: ' config/local.json ' } });
    h.render();
    byLabel(h, newPath).props.onKeyDown({ key: 'Enter' });
    await h.flush();
    expect(sent()).toEqual([
      worktreeRequest(project, {
        ...project.worktree!,
        copy_paths: ['.env', '.env.local', 'config/local.json'],
      }),
    ]);
    expect(sent()[0]!.input.command).toEqual(project.worktree!.command);
    expect(hasLabel(h, newPath)).toBe(false);
  });
});

describe('setup command', () => {
  const edit = async (h: HookHost<any>, value: string, end: 'blur' | 'enter') => {
    byLabel(h, command).props.onChange({ target: { value } });
    h.render();
    if (end === 'blur') byLabel(h, command).props.onBlur();
    else byLabel(h, command).props.onKeyDown({ key: 'Enter' });
    await h.flush();
    h.render();
  };

  it('saves the split command on blur, keeping its timeout', async () => {
    const { h } = await mount(project);
    await edit(h, 'sh -c "make all"', 'blur');
    expect(sent()).toEqual([
      worktreeRequest(project, {
        copy_paths: ['.env', '.env.local'],
        command: { argv: ['sh', '-c', 'make all'], timeout_ms: 60000 },
      }),
    ]);
    expect(byLabel(h, command).props.value).toBe("sh -c 'make all'");
  });
});

describe('stale worktree cleanup', () => {
  const cleanupRow = (h: HookHost<any>) =>
    find(tree(h), (n) => n.props.settingId === 'worktrees.cleanup');
  it('asks first, naming the count, the size and what is kept', async () => {
    const { h } = await mount(project);
    cleanupButton(h).props.onClick();
    h.render();
    const dialog = find(tree(h), (n) => n.props.open !== undefined && n.props.onOpenChange);
    expect(dialog.props.open).toBe(true);
    expect(text(dialog)).toContain(
      t(
        {
          id: 'settings.worktreeSetup.pruneBodySize',
          defaultMessage:
            '{count, plural, one {# worktree} other {# worktrees}} taking {size} will be removed. Worktrees left by archived sessions are deleted; commits are not affected.',
        },
        { count: 3, size: '1.2 GB' },
      ),
    );
    expect(text(dialog)).toContain('3 个工作树');
    expect(sent()).toEqual([]);
  });

  it('prunes on confirm, holds the buttons meanwhile, then notifies and reads again', async () => {
    const answer = deferred<BridgeResult<unknown>>();
    bridge.answers = [answer.promise];
    const { h } = await mount(project);
    cleanupButton(h).props.onClick();
    h.render();
    confirmButton(h).props.onClick();
    await h.flush();
    expect(sent()).toEqual([
      { type: 'workspace.prune_stale', input: { project_id: project.id }, expected_revision: null },
    ]);
    expect(cleanupButton(h).props.disabled).toBe(true);
    expect(confirmButton(h).props.disabled).toBe(true);

    const before = staleReads();
    bridge.stale = { count: 0, size_bytes: 0, worktree_root: '/data/Pantheon Workspaces' };
    answer.resolve({ ok: true, value: { removed: 3 } });
    await h.flush();
    h.render();
    await h.flush();
    expect(toasts).toEqual([{ title: '清理了 3 个工作树' }]);
    expect(staleReads()).toBeGreaterThan(before);
    expect(text(cleanupRow(h))).toContain(say('nothingStale'));
    expect(
      find(tree(h), (n) => n.props.open !== undefined && n.props.onOpenChange).props.open,
    ).toBe(false);
  });
});
