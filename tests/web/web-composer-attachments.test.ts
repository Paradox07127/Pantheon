import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@pantheon/domain';
import type { AttachmentMeta, WorkbenchSession } from '@pantheon/protocol';
import { Menu } from '../../apps/web/node_modules/@base-ui/react/menu/index.mjs';
import {
  find,
  type HookHost,
  mount as host,
  named,
  nodes,
  text,
  unmountAll,
} from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
import { draftKey, useDrafts, type DraftAttachment } from '@/data/drafts';
import { newSessionInput } from '@/screens/sessions/model';
import { useAttachments, useQueueDispatch, useQueued } from '@/screens/sessions/parts';
import { SessionCompose } from '@/screens/sessions/SessionsScreen';
import { zh } from './i18n-setup.js';

const meta = (id: string, mime = 'text/plain'): AttachmentMeta => ({
  id,
  name: `name of ${id}`,
  mime,
  size: 3,
});
const listed: WorkbenchSession = {
  id: 'session-a',
  created_at: '2026-01-01T00:00:00.000Z',
  title: 'title of session-a',
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: 'workspace-a',
  workspace_kind: 'linked_worktree',
  state: 'running',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-01-01T00:00:00.000Z',
  changes: null,
  merge: null,
};
const running: Session = {
  id: 'session-a',
  revision: 2,
  project_id: 'project-a',
  runtime: 'claude',
  state: 'running',
  turn_count: 1,
};

let session: Session;
let command: ReturnType<typeof vi.fn>;
let chooseFiles: ReturnType<typeof vi.fn>;
let attachFile: ReturnType<typeof vi.fn>;

beforeEach(() => {
  session = running;
  useDrafts.setState({ drafts: {}, answers: {} });
  useQueued.setState({ queued: {} });
  mock.board = {
    status: { state: 'live' },
    board: { cursor: 1, projects: [] },
    events: [],
    resync: 0,
    refresh() {},
  };
  command = vi.fn(async () => ({ ok: true, value: {} }));
  chooseFiles = vi.fn(async () => ({ ok: true, value: [] }));
  let uploaded = 0;
  attachFile = vi.fn(async (_project: string, name: string, mime: string) => ({
    ok: true,
    value: { id: `uploaded-${++uploaded}`, name, mime, size: 3 },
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

describe('attachment list', () => {
  // The list lives in the draft store, which these tests read on the next render.
  const list = () => host(() => useAttachments('project-a', draftKey('project-a', 'session-a')));

  it('appends the files chosen in the dialog', async () => {
    chooseFiles.mockResolvedValueOnce({ ok: true, value: [meta('file-a')] });
    chooseFiles.mockResolvedValueOnce({ ok: true, value: [meta('file-b'), meta('file-c')] });
    const h = list();
    await h.value.choose();
    await h.flush();
    await h.value.choose();
    h.render();
    expect(chooseFiles).toHaveBeenCalledWith('project-a');
    expect(h.value.items.map((a: DraftAttachment) => a.id)).toEqual(['file-a', 'file-b', 'file-c']);
    expect(h.value.error).toBeNull();
  });

  it('uploads each pasted or dropped file once with its name, type and bytes', async () => {
    const h = list();
    await h.value.addFiles([
      new File(['png'], 'shot.png', { type: 'image/png' }),
      new File(['txt'], 'notes.txt', { type: 'text/plain' }),
    ]);
    h.render();
    expect(attachFile.mock.calls).toEqual([
      ['project-a', 'shot.png', 'image/png', new Uint8Array([112, 110, 103])],
      ['project-a', 'notes.txt', 'text/plain', new Uint8Array([116, 120, 116])],
    ]);
    expect(h.value.items.map((a: DraftAttachment) => a.name)).toEqual(['shot.png', 'notes.txt']);
    expect(h.value.pending).toEqual([]);
  });

  it('keeps a failed upload apart from the others and sends it again on retry', async () => {
    attachFile.mockResolvedValueOnce({
      ok: false,
      error: { code: 'attachment_too_large', message: 'too large' },
    });
    const h = list();
    await h.value.addFiles([new File(['a'], 'a.txt'), new File(['b'], 'b.txt')]);
    h.render();
    expect(h.value.items.map((a: DraftAttachment) => a.name)).toEqual(['b.txt']);
    expect(h.value.pending).toMatchObject([
      { state: 'failed', error: expect.stringContaining('too large') },
    ]);
    expect(h.value.error).toBeNull();
    expect(useDrafts.getState().drafts[draftKey('project-a', 'session-a')]?.uploading).toBe(0);
    await h.value.retry(h.value.pending[0]!.id);
    h.render();
    expect(attachFile.mock.calls.map(([, name]) => name)).toEqual(['a.txt', 'b.txt', 'a.txt']);
    expect(h.value.items.map((a: DraftAttachment) => a.name)).toEqual(['b.txt', 'a.txt']);
    expect(h.value.pending).toEqual([]);
  });
});

describe('composer attachments', () => {
  const mount = () => host(() => SessionCompose({ session, listed, title: 'title of session-a' }));
  const box = (h: HookHost<any>) => find(h.value, (n) => n.type === 'textarea');
  const key = (extra: object) => ({
    key: 'Enter',
    shiftKey: false,
    altKey: false,
    nativeEvent: { isComposing: false },
    preventDefault() {},
    ...extra,
  });
  async function attach(h: HookHost<any>, ...items: AttachmentMeta[]) {
    chooseFiles.mockResolvedValueOnce({ ok: true, value: items });
    find(
      h.value,
      (n) => text(n) === zh('sessions.composer.addFile') && n.props.onClick,
    ).props.onClick();
    await h.flush();
    h.render();
  }
  function type(h: HookHost<any>, input: string) {
    box(h).props.onChange({ target: { value: input } });
    h.render();
  }
  const strip = (h: HookHost<any>) => named(h.value, 'AttachmentStrip').props;

  it('sends the attachment ids with the message and then clears them', async () => {
    session = { ...running, state: 'open' };
    const h = mount();
    await attach(h, meta('file-a'), meta('file-b'));
    expect(strip(h).items.map((a: AttachmentMeta) => a.id)).toEqual(['file-a', 'file-b']);
    type(h, 'look at these');
    box(h).props.onKeyDown(key({}));
    await h.flush();
    expect(command.mock.calls.map(([c]) => c.input)).toEqual([
      { session_id: 'session-a', input: 'look at these', attachments: ['file-a', 'file-b'] },
    ]);
    expect(strip(h).items).toEqual([]);
  });

  it('uploads pasted files and leaves pasted text alone', async () => {
    const h = mount();
    const prevent = vi.fn();
    box(h).props.onPaste({
      clipboardData: { files: [], getData: () => '' },
      preventDefault: prevent,
    });
    expect(prevent).not.toHaveBeenCalled();
    box(h).props.onPaste({
      clipboardData: {
        files: [new File(['png'], 'shot.png', { type: 'image/png' })],
        getData: () => '',
      },
      preventDefault: prevent,
    });
    await h.flush();
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(attachFile).toHaveBeenCalledWith(
      'project-a',
      'shot.png',
      'image/png',
      expect.any(Uint8Array),
    );
    h.render();
    expect(strip(h).items.map((a: AttachmentMeta) => a.name)).toEqual(['shot.png']);
  });

  it('queues the attachments with the message and sends their ids later', async () => {
    const h = mount();
    await attach(h, meta('file-a'));
    type(h, 'later');
    box(h).props.onKeyDown(key({}));
    h.render();
    expect(useQueued.getState().queued['session-a']).toEqual([
      { text: 'later', attachments: [meta('file-a')], skills: [] },
    ]);
    expect(strip(h).items).toEqual([]);
    session = { ...running, state: 'open' };
    mock.board.board.sessions = [session];
    await host(() => useQueueDispatch()).flush();
    expect(command.mock.calls.map(([c]) => c.input)).toEqual([
      { session_id: 'session-a', input: 'later', attachments: ['file-a'] },
    ]);
  });
});

describe('composer session references', () => {
  const other = (n: number): WorkbenchSession => ({
    ...listed,
    id: `session-${n}`,
    title: `title of session-${n}`,
  });
  const others = [other(1), other(2)];
  const mount = (sessions = [listed, ...others]) =>
    host(() => SessionCompose({ session, listed, title: 'title of session-a', sessions }));
  const box = (h: HookHost<any>) => find(h.value, (n) => n.type === 'textarea');
  const options = (h: HookHost<any>) =>
    nodes(find(h.value, (n) => n.type === Menu.SubmenuRoot)).filter((n) => n.type === Menu.Item);
  function refer(h: HookHost<any>, title: string) {
    find(options(h), (n) => text(n) === title).props.onClick();
    h.render();
  }
  const strip = (h: HookHost<any>) => named(h.value, 'AttachmentStrip').props;
  const refIds = (h: HookHost<any>) => strip(h).refs.map((s: WorkbenchSession) => s.id);
  function send(h: HookHost<any>, input: string, extra: object = {}) {
    box(h).props.onChange({ target: { value: input } });
    h.render();
    box(h).props.onKeyDown({
      key: 'Enter',
      shiftKey: false,
      altKey: false,
      nativeEvent: { isComposing: false },
      preventDefault() {},
      ...extra,
    });
  }

  it('sends the referred sessions with the message and then clears them', async () => {
    session = { ...running, state: 'open' };
    const h = mount();
    refer(h, 'title of session-1');
    refer(h, 'title of session-2');
    send(h, 'compare these');
    await h.flush();
    expect(command.mock.calls.map(([c]) => c.input)).toEqual([
      {
        session_id: 'session-a',
        input: 'compare these',
        refs: [
          { kind: 'session', id: 'session-1' },
          { kind: 'session', id: 'session-2' },
        ],
      },
    ]);
    h.render();
    expect(refIds(h)).toEqual([]);
  });
});

describe('long pasted text', () => {
  const mount = (shown: WorkbenchSession = listed) =>
    host(() => SessionCompose({ session, listed: shown, title: 'title of session-a' }));
  const box = (h: HookHost<any>) => find(h.value, (n) => n.type === 'textarea');
  const strip = (h: HookHost<any>) => named(h.value, 'AttachmentStrip').props;
  async function paste(h: HookHost<any>, pasted: string) {
    const prevent = vi.fn();
    box(h).props.onPaste({
      clipboardData: {
        files: [],
        getData: (type: string) => (type === 'text/plain' ? pasted : ''),
      },
      preventDefault: prevent,
    });
    await h.flush();
    h.render();
    return prevent;
  }

  it('uploads text of more than 4000 characters as a file and leaves the box as it was', async () => {
    const h = mount();
    box(h).props.onChange({ target: { value: 'before' } });
    h.render();
    const prevent = await paste(h, 'x'.repeat(4001));
    expect(prevent).toHaveBeenCalled();
    expect(attachFile).toHaveBeenCalledWith(
      'project-a',
      'pasted-text.txt',
      'text/plain',
      new TextEncoder().encode('x'.repeat(4001)),
    );
    expect(box(h).props.value).toBe('before');
    expect(strip(h).items).toMatchObject([{ name: 'pasted-text.txt', lines: 1 }]);
  });
});

describe('new session input with attachments', () => {
  const base = {
    projectId: 'project',
    runtime: 'claude',
    permissionMode: 'ask',
    input: 'go',
  } as const;

  it('carries the attachment ids when there are some', () => {
    expect(newSessionInput({ ...base, attachments: ['file-a'] })).toEqual({
      project_id: 'project',
      runtime: 'claude',
      permission_mode: 'ask',
      input: 'go',
      attachments: ['file-a'],
    });
  });
});
