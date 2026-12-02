import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { AttachmentMeta } from '@pantheon/protocol';
import { zh, zhf } from './i18n-setup.js';
import { deferred, find, type HookHost, mount, nodes, unmountAll } from './web-hook-host.js';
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
import { draftKey, useDrafts } from '@/data/drafts';
import { useAttachments } from '@/screens/sessions/parts';
import { NewSession } from '@/screens/sessions/SessionsScreen';

const meta = (id: string): AttachmentMeta => ({
  id,
  name: `name of ${id}`,
  mime: 'text/plain',
  size: 3,
});
const PROJECTS = ['project-a', 'project-b', 'project-c', 'project-d', 'project-e', 'project-f'];

let command: ReturnType<typeof vi.fn>;
let chooseFiles: ReturnType<typeof vi.fn>;
let snapshotWindow: ReturnType<typeof vi.fn>;
let attachFile: ReturnType<typeof vi.fn>;

beforeEach(() => {
  useDrafts.setState({ drafts: {}, answers: {} });
  mock.board = {
    board: { cursor: 1, projects: PROJECTS.map((id) => ({ id, name: id })) },
    events: [],
    status: { state: 'live' },
    resync: 0,
    refresh() {},
  };
  command = vi.fn(async () => ({ ok: true, value: { id: 'session-new' } }));
  chooseFiles = vi.fn(async () => ({ ok: true, value: [] }));
  snapshotWindow = vi.fn(async () => ({ ok: true, value: meta('snapshot') }));
  attachFile = vi.fn(async (_project: string, name: string) => ({
    ok: true,
    value: { ...meta(`att-${name}`), name },
  }));
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
  vi.stubGlobal('window', {
    pantheon: {
      query: vi.fn(async (method: string) => ({
        ok: false,
        error: { code: 'unknown_route', message: method },
      })),
      command,
      chooseFiles,
      snapshotWindow,
      attachFile,
    },
    addEventListener() {},
    removeEventListener() {},
  });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});
describe('a new session sent while its draft changes', () => {
  const labelled = (label: string) => (n: ReactElement<any>) => n.props['aria-label'] === label;
  async function open(projectId: string) {
    const onClose = vi.fn();
    const h = mount(() =>
      NewSession({
        projectId,
        defaults: undefined,
        focus: 0,
        onCreated: () => {},
        recent: [],
        onOpen: () => {},
        onClose,
      }),
    );
    await h.flush();
    const files = mount(() => useAttachments(projectId, draftKey(projectId, null)));
    return { h, files, onClose, key: draftKey(projectId, null) };
  }
  const region = (h: HookHost<any>) => find(h.value, labelled(zh('sessions.composer.newSession')));
  function type(h: HookHost<any>, input: string) {
    find(h.value, labelled(zh('sessions.composer.firstMessage'))).props.onChange({
      target: { value: input },
    });
    h.render();
  }
  const press = (h: HookHost<any>, key: string, meta: boolean, isComposing = false) =>
    region(h).props.onKeyDown({
      key,
      code: key,
      metaKey: meta,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      nativeEvent: { isComposing },
      isDefaultPrevented: () => false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
  const creates = () =>
    command.mock.calls.filter(([c]: any[]) => c.type === 'session.create').map(([c]: any[]) => c);

  it('keeps the message and says why when a file it waits for fails to upload', async () => {
    const { h, files, key } = await open('project-a');
    const upload = deferred<unknown>();
    attachFile.mockReturnValueOnce(upload.promise);
    type(h, 'see the file');
    const adding = files.value.addFiles([new File(['a'], 'a.txt')]);
    press(h, 'Enter', true);
    await h.flush();
    upload.resolve({ ok: false, error: { code: 'attachment_too_large', message: 'too large' } });
    await adding;
    await h.flush();
    expect(creates()).toEqual([]);
    expect(useDrafts.getState().drafts[key]?.text).toBe('see the file');
    const alert = nodes(h.value).find((n) => n.props.role === 'alert');
    expect(alert?.props.children).toBe(
      zhf('sessions.composer.attachmentFailed', { name: 'a.txt' }),
    );
  });
});
