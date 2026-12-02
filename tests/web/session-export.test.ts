import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { SessionTurn } from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { find, mount, nodes, text, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';
const mock = vi.hoisted(() => ({ board: {} as any, shell: {} as any, toast: (() => '') as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector(mock.shell), {
    getState: () => mock.shell,
  }),
}));
vi.mock('@/components/Toast', async (actual) => ({
  ...(await actual<object>()),
  toast: (options: unknown) => mock.toast(options),
}));
import { buildTranscript, type TurnView } from '@/data/transcript';
import type { DaemonEvent } from '@/data/sync';
import { sessionMarkdown } from '@/screens/sessions/export-markdown';
import { SessionListRow } from '@/screens/sessions/SessionsScreen';
import { showThreadTurns } from '@/screens/sessions/trace';

const turn = (id: string, input: string, extra: Partial<SessionTurn> = {}): SessionTurn =>
  ({
    id,
    project_id: 'project-a',
    session_id: 'session-a',
    input,
    kind: 'send',
    delivery: 'delivered',
    state: 'completed',
    ...extra,
  }) as SessionTurn;

let sequence = 0;
const event = (turn_id: string, kind: string, payload: object): DaemonEvent => ({
  sequence: ++sequence,
  event_id: `event-${sequence}`,
  kind,
  aggregate_id: 'session-a',
  aggregate_revision: sequence,
  project_id: 'project-a',
  causation_id: '',
  created_at: sequence,
  payload: { turn_id, ...payload },
});
const said = (turn_id: string, text: string) => event(turn_id, 'agent.message.delta', { text });
const read = (turn_id: string, id: string, file_path: string) => [
  event(turn_id, 'agent.tool.started', { tool_call_id: id, name: 'Read', input: { file_path } }),
  event(turn_id, 'agent.tool.completed', { tool_call_id: id, ok: true, output: 'file body' }),
];

const copyMenuLabel = zh('sessions.model.menu.copy');
const exportMarkdown = zh('sessions.export.exportMarkdown');

const createdAt = new Date(2026, 10, 3, 9, 5);
const exportedAt = new Date(2026, 10, 13, 14, 30).getTime();
const source = (turns: readonly TurnView[], extra: object = {}) => ({
  title: 'Release notes',
  project: 'Atlas',
  branch: 'feature/notes',
  runtime: 'claude',
  model: 'claude-opus-4',
  created_at: createdAt.toISOString(),
  turns,
  folders: ['/work/a'],
  ...extra,
});

describe('session as Markdown', () => {
  it('writes each turn as the user message and the agent reply under their names', () => {
    const turns = [turn('turn-1', 'Summarise the release'), turn('turn-2', 'Shorter, please')];
    const { turns: views } = buildTranscript(turns, [
      said('turn-1', 'Here is **the** summary.'),
      said('turn-2', 'Done.'),
    ]);
    const markdown = sessionMarkdown(source(views), exportedAt);
    expect(markdown.split('\n- 导出于：2026-11-13 14:30\n\n')[1]).toBe(
      [
        '## 你',
        '',
        'Summarise the release',
        '',
        '## Claude',
        '',
        'Here is **the** summary.',
        '',
        '## 你',
        '',
        'Shorter, please',
        '',
        '## Claude',
        '',
        'Done.',
        '',
      ].join('\n'),
    );
  });
});

const listed = (extra: Partial<WorkbenchSession> = {}): WorkbenchSession => ({
  id: 'session-a',
  created_at: createdAt.toISOString(),
  title: 'Release notes',
  runtime: 'claude',
  branch: 'feature/notes',
  model: 'claude-opus-4',
  effort: null,
  permission_mode: 'ask',
  workspace_id: 'workspace-a',
  workspace_kind: 'linked_worktree',
  state: 'running',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: createdAt.toISOString(),
  changes: null,
  merge: null,
  ...extra,
});
const workspace = { id: 'workspace-a', path: '/work/a', base_sha: 'abc1234' };

describe('session export from the menus', () => {
  let toasts: { title: string; kind?: string }[];
  let clipboard: ReturnType<typeof vi.fn>;
  let query: ReturnType<typeof vi.fn>;
  let links: { href: string; download: string; click: ReturnType<typeof vi.fn> }[];
  let blobs: Blob[];
  const item = (tree: unknown, label: string): ReactElement<any> =>
    nodes(tree as any).find(
      (n) =>
        typeof n.type !== 'string' && typeof n.props.onClick === 'function' && text(n) === label,
    )!;
  const copyMenu = (tree: unknown) => find(tree as any, (n) => n.props.label === copyMenuLabel);
  const row = () =>
    mount(() => SessionListRow({ session: listed(), on: true, now: 0, onSelect() {} }));
  const history = [
    said('turn-1', 'Partial answer so far'),
    ...read('turn-1', 'call-9', '/work/a/notes.md'),
  ];

  beforeEach(() => {
    toasts = [];
    links = [];
    blobs = [];
    mock.toast = (options: { title: string; kind?: string }) => {
      toasts.push(options);
      return '';
    };
    mock.board = {
      board: {
        sessions: [{ id: 'session-a', revision: 5, project_id: 'project-a' }],
        session_turns: [turn('turn-1', 'Write the notes', { state: 'running' })],
        projects: [{ id: 'project-a', name: 'Atlas', roots: ['/repo'] }],
        workspaces: [workspace],
        cursor: 1,
      },
      events: [],
      status: { state: 'live' },
      resync: 0,
      refresh() {},
    };
    mock.shell = { sessionId: null, followFirstSession: vi.fn(), openSession: vi.fn() };
    clipboard = vi.fn(async () => {});
    query = vi.fn(async (name: string) =>
      name === 'events'
        ? { ok: true, value: { events: history, cursor: history.at(-1)!.sequence } }
        : { ok: false, error: { code: 'not_found', message: 'no preflight' } },
    );
    vi.stubGlobal('window', {
      pantheon: { command: vi.fn(), query },
      addEventListener() {},
      removeEventListener() {},
    });
    vi.stubGlobal('navigator', { clipboard: { writeText: clipboard } });
    vi.stubGlobal('document', {
      createElement: () => {
        const link = { href: '', download: '', click: vi.fn() };
        links.push(link);
        return link;
      },
    });
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      blobs.push(blob as Blob);
      return 'blob:session';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  });
  afterEach(() => {
    unmountAll();
    showThreadTurns(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('downloads the export as a Markdown file named after the session', async () => {
    const h = row();
    item(copyMenu(h.value), exportMarkdown).props.onClick();
    await h.flush();
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ href: 'blob:session', download: 'Release notes.md' });
    expect(links[0]!.click).toHaveBeenCalledTimes(1);
    expect(blobs[0]!.type).toBe('text/markdown');
    expect(await blobs[0]!.text()).toContain('## Claude\n\nPartial answer so far\n');
    expect(clipboard).not.toHaveBeenCalled();
  });
});
