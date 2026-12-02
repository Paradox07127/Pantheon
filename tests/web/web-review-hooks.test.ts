import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HookHost, find, named, nodes, text, mount, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({
  board: { board: null as any, events: [] as any[], status: { state: 'live' }, cursor: 0 },
  refresh: vi.fn(),
  command: vi.fn(),
  listeners: new Set<() => void>(),
  page: 'extensions',
}));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => ({ ...mock.board, refresh: mock.refresh }),
    subscribe: (listener: () => void) => {
      mock.listeners.add(listener);
      return () => mock.listeners.delete(listener);
    },
  }),
}));
vi.mock('@/store', () => ({
  useShell: (selector: any) => selector({ openSession() {} }),
}));
vi.mock('@/screens/settings/view', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSettingsView: (select: any) =>
    select({
      runtime: 'codex',
      setRuntime() {},
      page: mock.page,
      setPage() {},
      detail: 'project',
      setDetail() {},
      query: '',
    }),
}));
vi.mock('@/data/project-defaults', async (actual) => ({
  ...(await actual<object>()),
  useProjectDefaults: () => ({ data: null, loading: false, error: null, reload() {} }),
  useLastProjectDefaults: () => null,
}));
vi.mock('@/screens/projects/view', () => ({
  useProjectsView: (select: any = (value: any) => value) =>
    select({
      query: '',
      selected: null,
      opening: false,
      setQuery() {},
      select() {},
      setOpening() {},
    }),
}));
import { ProjectSettingsScreen } from '@/screens/settings/ProjectSettingsScreen';
import { FolderFields } from '@/screens/projects/EnvironmentFields';
import { zh, zhf } from './i18n-setup.js';

const button = (tree: any, label: string) =>
  find(tree, (n) => n.type === 'button' && text(n) === label);

function child(node: any) {
  return mount(() => node.type(node.props));
}
// The extensions are a part of the open project's page on the projects page.
const extensionsPage = (screen: HookHost<any>) =>
  child(named(child(child(named(screen.value, 'ProjectListPage')).value).value, 'ExtensionsPage'));
const blank = () => ({
  cursor: 0,
  projects: [],
  sessions: [],
  session_turns: [],
  workspaces: [],
});
const project = {
  id: 'project',
  name: 'Project name',
  roots: ['/work/project'],
  revision: 1,
};
const inventory = {
  runtime: 'codex',
  mcp_servers: [],
  plugins: [],
  skills: [],
  apps: true,
  connectors: [],
  hooks: [],
};
beforeEach(() => {
  project.revision = 1;
  mock.page = 'extensions';
  mock.board = { board: blank(), events: [], status: { state: 'live' }, cursor: 0 };
  mock.command.mockReset();
  mock.command.mockResolvedValue({ ok: true, value: {} });
  vi.stubGlobal('window', {
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false }),
    pantheon: {
      command: mock.command,
      query: vi.fn(async (method: string) => ({
        ok: true,
        value: method === 'events' ? { events: [], cursor: 0 } : inventory,
      })),
      editors: async () => ({ ok: true, value: { editors: [], selected: null } }),
      chooseEditor: vi.fn(async () => ({ ok: true, value: null })),
      terminals: async () => ({ ok: true, value: { terminals: [], selected: null } }),
      chooseTerminal: vi.fn(async () => ({ ok: true, value: null })),
    },
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

it('lists the bridge terminals in settings, saves the choice, and reports a removed terminal', async () => {
  mock.page = 'editor';
  const terminals = [
    { id: 'Terminal', name: 'Terminal' },
    { id: 'Ghostty', name: 'Ghostty' },
    { id: 'iTerm', name: 'iTerm' },
  ];
  window.pantheon!.terminals = vi.fn(async () => ({
    ok: true as const,
    value: { terminals, selected: 'Terminal' },
  }));
  const chooseTerminal = vi.fn(async (id: string) =>
    id === 'iTerm'
      ? { ok: false as const, error: { code: 'terminal_unavailable', message: 'gone' } }
      : { ok: true as const, value: null },
  );
  window.pantheon!.chooseTerminal = chooseTerminal;
  const screen = mount(() => ProjectSettingsScreen());
  const app = child(named(screen.value, 'AppPage'));
  const page = child(named(app.value, 'EditorPage'));
  const pickers = nodes(page.value).filter(
    (node) => typeof node.type === 'function' && node.type.name === 'EditorPicker',
  );
  expect(pickers.map((picker) => picker.props.label)).toEqual([
    zh('settings.editor.editor'),
    zh('settings.editor.terminal'),
  ]);
  const picker = child(pickers[1]!);
  await picker.flush();
  expect(window.pantheon!.terminals).toHaveBeenCalledOnce();
  expect(
    find(
      picker.value,
      (node) => node.props['aria-label'] === zh('settings.editor.externalTerminal'),
    ),
  ).toBeDefined();
  const select = () => find(picker.value, (node) => Array.isArray(node.props.items));
  expect(select().props.items).toEqual(
    terminals.map(({ id, name }) => ({ value: id, label: name })),
  );
  expect(text(picker.value)).toContain('Ghostty');
  expect(select().props.value).toBe('Terminal');
  select().props.onValueChange('Ghostty');
  await picker.flush();
  expect(chooseTerminal).toHaveBeenCalledWith('Ghostty');
  expect(window.pantheon!.chooseEditor).not.toHaveBeenCalled();
  expect(select().props.value).toBe('Ghostty');
  select().props.onValueChange('iTerm');
  await picker.flush();
  expect(chooseTerminal).toHaveBeenCalledWith('iTerm');
  expect(text(find(picker.value, (node) => node.props.role === 'alert'))).toBe(
    zhf('settings.editor.gone', { label: zh('settings.editor.terminal') }),
  );
  expect(select().props.value).toBe('Ghostty');
});

it('adds every picked folder at once and names the ones it skips', async () => {
  const onChange = vi.fn();
  window.pantheon!.chooseDirectories = vi.fn(async () => ({
    ok: true as const,
    value: ['/work/docs', '/work/app/src', '/work/site'],
  }));
  const h = mount(() => FolderFields({ value: ['/work/app'], onChange }));
  button(h.value, zh('projects.folders.add')).props.onClick();
  await h.flush();
  expect(onChange).toHaveBeenCalledWith(['/work/app', '/work/docs', '/work/site']);
  expect(text(h.value)).toContain(zh('projects.folders.insideListed'));
  expect(text(h.value)).toContain('/work/app/src');
});

it('shows a user-level MCP server and skill on, and saves turning them off in the closing list', async () => {
  window.pantheon!.query = vi.fn(async () => ({
    ok: true as const,
    value: {
      ...inventory,
      mcp_servers: [
        { name: 'personal', enabled: true, user: true },
        { name: 'repository', enabled: true },
      ],
      skills: [{ id: '/home/skills/notes/SKILL.md', name: 'notes', enabled: true, user: true }],
    },
  }));
  mock.board.board.projects = [project];
  const screen = mount(() => ProjectSettingsScreen());
  const h = extensionsPage(screen);
  await h.flush();
  const entries = () =>
    nodes(child(named(h.value, 'Groups')).value).filter(
      (n) => typeof n.type === 'function' && n.type.name === 'Entry',
    );
  const [personal, repository, notes] = entries();
  expect([personal, repository, notes].map((entry) => entry!.props.loaded)).toEqual([
    true,
    true,
    true,
  ]);
  personal!.props.onChange(false);
  h.render();
  entries()[2]!.props.onChange(false);
  h.render();
  expect(
    entries()
      .slice(0, 3)
      .map((entry) => entry.props.loaded),
  ).toEqual([false, true, false]);
  button(h.value, zh('settings.common.save')).props.onClick();
  await h.flush();
  expect(mock.command).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'project.extensions.set',
      input: {
        project_id: project.id,
        runtime: 'codex',
        overrides: {
          disabled_mcp_servers: ['personal'],
          disabled_plugins: [],
          disabled_skills: ['/home/skills/notes/SKILL.md'],
          disable_apps: false,
          disable_hooks: false,
        },
      },
    }),
  );
});
