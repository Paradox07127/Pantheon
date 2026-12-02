import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImportCandidate, RuntimeStatus } from '@pantheon/protocol';
import { find, mount, named, nodes, text, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({
  board: {} as any,
  command: vi.fn(),
  query: vi.fn(),
  candidates: [] as unknown[],
  indexing: null as unknown,
  statuses: [] as unknown[],
  refresh: vi.fn(),
}));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => ({ ...mock.board, refresh() {} }),
  }),
}));
vi.mock('@/screens/projects/view', () => ({
  useProjectsView: () => ({ query: '', opening: false, setQuery() {}, setOpening() {} }),
}));
vi.mock('@/data/runtime-status', async (actual) => ({
  ...(await actual<object>()),
  useRuntimeStatus: () => ({
    read: { state: 'ready', statuses: mock.statuses },
    unavailable: {},
    refresh: mock.refresh,
  }),
}));
vi.mock('@/data/import', () => ({
  useImportCandidates: () => ({
    data: { indexing: mock.indexing, candidates: mock.candidates },
    loading: false,
    error: null,
    reload() {},
  }),
}));
import { ProjectsScreen } from '@/screens/projects/ProjectsScreen';
import { Welcome } from '@/screens/projects/Welcome';
import { zh } from './i18n-setup.js';

const candidate = (name: string, extra: Partial<ImportCandidate> = {}): ImportCandidate => ({
  root: `/work/${name}`,
  name,
  git: true,
  remote: null,
  sessions: 3,
  runtimes: ['claude'],
  last_active_at: '2026-11-10T00:00:00.000Z',
  preselected: false,
  ...extra,
});

const status = (runtime: string, extra: Partial<RuntimeStatus> = {}): RuntimeStatus => ({
  runtime,
  enabled: true,
  installed: true,
  version: '1.0.0',
  min_version: '1.0.0',
  version_ok: true,
  auth: { state: 'ok', email: `${runtime}@example.com`, plan: 'max' },
  checked_at: '2026-11-11T00:00:00.000Z',
  ...extra,
});

beforeEach(() => {
  mock.board = {
    board: { cursor: 1, projects: [], project_briefs: [] },
    events: [],
    status: { state: 'live' },
  };
  mock.candidates = [
    candidate('alpha'),
    candidate('beta', { preselected: true }),
    candidate('scratch', { excluded: 'temporary' }),
  ];
  mock.indexing = null;
  mock.statuses = [status('claude'), status('codex', { auth: { state: 'logged_out' } })];
  mock.refresh.mockReset();
  mock.command.mockReset();
  mock.query.mockReset();
  mock.query.mockResolvedValue({ ok: true, value: null });
  vi.stubGlobal('window', {
    addEventListener() {},
    removeEventListener() {},
    pantheon: {
      command: mock.command,
      query: mock.query,
      runtimeLogin: vi.fn(async () => ({ ok: true, value: undefined })),
    },
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const welcome = (onOpened = vi.fn()) =>
  mount(() => Welcome({ onOpenFolder() {}, onOpened, onHold() {} }));
const boxes = (tree: unknown) =>
  nodes(tree as never).filter((n) => n.type === 'input' && n.props.type === 'checkbox');
const dropZone = (tree: unknown) =>
  find(tree as never, (n) => n.props['aria-label'] === zh('projects.import.openFolder'));
const importButton = (tree: unknown) =>
  find(tree as never, (n) => n.type === 'button' && text(n).startsWith('导入'));

describe('projects screen first run', () => {
  it('shows the welcome when no project is visible', () => {
    const h = mount(() => ProjectsScreen({ onOpenSettings() {}, onOpenProject() {} }));
    expect(() => named(h.value, 'Welcome')).not.toThrow();
  });
});

describe('welcome runtimes', () => {
  it("shows a usable runtime's account and offers a logged-out one its login", async () => {
    const rows = named(welcome().value, 'RuntimeRows');
    const h = mount(() => (rows.type as (props: unknown) => never)(rows.props));
    const all = text(h.value);
    expect(all).toContain('claude@example.com');
    expect(all).toContain(zh('data.runtimeStatus.loggedOut'));
    const login = find(
      h.value,
      (n) => n.type === 'button' && text(n) === zh('projects.runtimes.login'),
    );
    login.props.onClick();
    await h.flush();
    expect(window.pantheon!.runtimeLogin).toHaveBeenCalledWith('codex');
    expect(mock.refresh).toHaveBeenCalledTimes(1);
  });
});

describe('welcome import', () => {
  it('opens a folder dropped on the drop zone as a project and enters it', async () => {
    mock.command.mockImplementation(async (c: any) => ({
      ok: true,
      value: { id: `id-${c.input.name}` },
    }));
    (window.pantheon as any).pathForFile = (file: { name: string }) => `/dropped/${file.name}`;
    const onOpened = vi.fn();
    const h = welcome(onOpened);
    const zone = () => dropZone(h.value);
    const over = { preventDefault: vi.fn(), dataTransfer: { types: ['Files'], dropEffect: '' } };
    zone().props.onDragOver(over);
    h.render();
    expect(over.preventDefault).toHaveBeenCalled();
    expect(over.dataTransfer.dropEffect).toBe('copy');
    expect(zone().props['data-over']).toBe('');
    zone().props.onDrop({
      preventDefault() {},
      dataTransfer: { types: ['Files'], files: [{ name: 'gamma' }] },
    });
    await h.flush();
    expect(mock.command.mock.calls.map(([c]) => [c.type, c.input])).toEqual([
      ['project.open', { name: 'gamma', roots: ['/dropped/gamma'] }],
    ]);
    expect(onOpened).toHaveBeenCalledWith('id-gamma');
    expect(zone().props['data-over']).toBeUndefined();
  });

  it('opens each checked folder as a project and enters the first', async () => {
    mock.command.mockImplementation(async (c: any) => ({
      ok: true,
      value: { id: `id-${c.input.name}` },
    }));
    const onOpened = vi.fn();
    const h = welcome(onOpened);
    boxes(h.value)
      .find((b) => b.props.value === '/work/alpha')!
      .props.onChange({ target: { checked: true } });
    h.render();
    importButton(h.value).props.onClick();
    await h.flush();
    expect(mock.command.mock.calls.map(([c]) => [c.type, c.input])).toEqual([
      ['project.open', { name: 'beta', roots: ['/work/beta'] }],
      ['project.open', { name: 'alpha', roots: ['/work/alpha'] }],
    ]);
    expect(onOpened).toHaveBeenCalledWith('id-beta');
  });
});
