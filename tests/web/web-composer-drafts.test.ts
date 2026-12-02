import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@pantheon/domain';
import type { AttachmentMeta, BridgeResult, WorkbenchSession } from '@pantheon/protocol';
import {
  deferred,
  find,
  type HookHost,
  mount as host,
  named,
  text,
  unmountAll,
} from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any }));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { useId: 'card' }),
);
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
import { useDrafts } from '@/data/drafts';
import { usePrefill, useQueued } from '@/screens/sessions/parts';
import { QuestionCard } from '@/components/QuestionCard';
import { NewSession, SessionCompose } from '@/screens/sessions/SessionsScreen';
import { zh } from './i18n-setup.js';

const meta = (id: string): AttachmentMeta => ({
  id,
  name: `name of ${id}`,
  mime: 'text/plain',
  size: 3,
});
const listed = (id: string): WorkbenchSession => ({
  id,
  created_at: '2026-01-01T00:00:00.000Z',
  title: `title of ${id}`,
  runtime: 'codex',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: `workspace-${id}`,
  workspace_kind: 'linked_worktree',
  state: 'idle',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-01-01T00:00:00.000Z',
  changes: null,
  merge: null,
});
const idle = (id: string): Session => ({
  id,
  revision: 2,
  project_id: 'project-a',
  runtime: 'codex',
  state: 'open',
  turn_count: 1,
});

let command: ReturnType<typeof vi.fn>;
let chooseFiles: ReturnType<typeof vi.fn>;
let attachFile: ReturnType<typeof vi.fn>;
const compose = (session: Session) =>
  host(() =>
    SessionCompose({ session, listed: listed(session.id), title: `title of ${session.id}` }),
  );
const box = (h: HookHost<any>) => find(h.value, (n) => n.type === 'textarea');
const strip = (h: HookHost<any>) => named(h.value, 'AttachmentStrip').props;
const ids = (h: HookHost<any>) => strip(h).items.map((a: AttachmentMeta) => a.id);
const key = (extra: object = {}) => ({
  key: 'Enter',
  shiftKey: false,
  altKey: false,
  nativeEvent: { isComposing: false },
  preventDefault() {},
  ...extra,
});
function type(h: HookHost<any>, input: string) {
  box(h).props.onChange({ target: { value: input } });
  h.render();
}
async function attach(h: HookHost<any>, ...items: AttachmentMeta[]) {
  chooseFiles.mockResolvedValueOnce({ ok: true, value: items });
  // Both composers add a file from their add menu.
  find(
    h.value,
    (n) => text(n) === zh('sessions.composer.addFile') && n.props.onClick,
  ).props.onClick();
  await h.flush();
  h.render();
}
function paste(h: HookHost<any>, name: string) {
  box(h).props.onPaste({
    clipboardData: { files: [new File(['png'], name, { type: 'image/png' })], getData: () => '' },
    preventDefault() {},
  });
}
const sent = () => command.mock.calls.map(([c]) => [c.type, c.input]);

beforeEach(() => {
  useDrafts.setState({ drafts: {}, answers: {} });
  useQueued.setState({ queued: {} });
  usePrefill.setState({ prefill: {} });
  mock.board = {
    board: { cursor: 1, projects: [] },
    events: [],
    resync: 0,
    status: { state: 'live' },
    refresh() {},
  };
  command = vi.fn(async () => ({ ok: true, value: { id: 'session-new' } }));
  chooseFiles = vi.fn(async () => ({ ok: true, value: [] }));
  attachFile = vi.fn(async (_project: string, name: string, mime: string) => ({
    ok: true,
    value: { id: `uploaded ${name}`, name, mime, size: 3 },
  }));
  vi.stubGlobal('window', {
    pantheon: {
      command,
      chooseFiles,
      attachFile,
      query: vi.fn(async () => ({ ok: true, value: [] })),
    },
    addEventListener() {},
    removeEventListener() {},
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('session composer drafts', () => {
  it('keeps each session draft when another session is opened and then returned to', async () => {
    const a = compose(idle('session-a'));
    type(a, 'half a thought');
    await attach(a, meta('file-a'));
    a.unmount();
    const b = compose(idle('session-b'));
    expect(box(b).props.value).toBe('');
    expect(ids(b)).toEqual([]);
    b.unmount();
    const back = compose(idle('session-a'));
    expect(box(back).props.value).toBe('half a thought');
    expect(ids(back)).toEqual(['file-a']);
  });

  it('waits for a pasted file to upload before sending', async () => {
    const upload = deferred<BridgeResult<AttachmentMeta>>();
    attachFile.mockReturnValueOnce(upload.promise);
    const h = compose(idle('session-a'));
    paste(h, 'shot.png');
    await h.flush();
    type(h, 'see the shot');
    box(h).props.onKeyDown(key());
    await h.flush();
    expect(command).not.toHaveBeenCalled();
    upload.resolve({ ok: true, value: meta('file-shot') });
    await h.flush();
    h.render();
    expect(sent()).toEqual([
      [
        'session.send',
        { session_id: 'session-a', input: 'see the shot', attachments: ['file-shot'] },
      ],
    ]);
    expect(ids(h)).toEqual([]);
    expect(box(h).props.value).toBe('');
  });
});

describe('new session drafts', () => {
  const props = (projectId: string) => ({
    projectId,
    defaults: undefined,
    focus: 0,
    onCreated() {},
    recent: [],
    onOpen() {},
    onClose() {},
  });

  it('keeps the new-session draft across a remount', async () => {
    const first = host(() => NewSession(props('project-a')));
    type(first, 'start the API');
    await attach(first, meta('file-a'));
    first.unmount();
    const again = host(() => NewSession(props('project-a')));
    expect(box(again).props.value).toBe('start the API');
    expect(ids(again)).toEqual(['file-a']);
  });
});

describe('question card drafts', () => {
  const onSend = vi.fn();
  const card = (permission: {
    id: string;
    questions: Parameters<typeof QuestionCard>[0]['questions'];
  }) =>
    host(() =>
      QuestionCard({
        draft: permission.id,
        questions: permission.questions,
        label: '',
        reason: null,
        busy: false,
        error: null,
        onSend,
      }),
    );
  const pick = (h: HookHost<any>, label: string) =>
    find(h.value, (n) => n.props.role === 'radio' && text(n).includes(label));
  const field = (h: HookHost<any>, id: string) =>
    find(h.value, (n) => n.props['aria-label'] === zh(id));

  it('keeps unfinished answers when the card mounts again', () => {
    const permission = {
      id: 'approval-ask',
      questions: [
        {
          question: 'Which package manager?',
          header: 'Tooling',
          options: [{ label: 'pnpm', description: '' }],
          multiSelect: false,
        },
        { question: 'Anything else?', header: '', options: [], multiSelect: false },
      ],
    };
    const first = card(permission);
    pick(first, 'pnpm').props.onClick();
    first.render();
    field(first, 'components.questionCard.answer').props.onChange({
      target: { value: 'run the linter' },
    });
    first.render();
    first.unmount();
    const again = card(permission);
    expect(pick(again, 'pnpm').props['aria-checked']).toBe(true);
    expect(field(again, 'components.questionCard.answer').props.value).toBe('run the linter');
  });
});
