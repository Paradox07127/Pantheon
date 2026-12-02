import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchSession } from '@pantheon/protocol';
import { mount, unmountAll } from './web-hook-host.js';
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
  }),
}));
import { markUnread, useUnread } from '@/data/unread';

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

const session = (id: string, minute: number): WorkbenchSession => ({
  id,
  created_at: at(0),
  title: `title of ${id}`,
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: `workspace-${id}`,
  workspace_kind: 'linked_worktree',
  state: 'idle',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: at(minute),
  changes: null,
  merge: null,
});

let stored: Map<string, string>;
let focus: boolean;
let listeners: Map<string, (() => void)[]>;
const fire = (type: string) => listeners.get(type)?.forEach((run) => run());
const target = {
  addEventListener: (type: string, run: () => void) =>
    listeners.set(type, [...(listeners.get(type) ?? []), run]),
  removeEventListener: (type: string, run: () => void) =>
    listeners.set(
      type,
      (listeners.get(type) ?? []).filter((r) => r !== run),
    ),
};

beforeEach(() => {
  stored = new Map();
  focus = true;
  listeners = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  vi.stubGlobal('window', target);
  vi.stubGlobal('document', { ...target, hasFocus: () => focus, visibilityState: 'visible' });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('unread sessions', () => {
  it('marks a session unread once its activity is newer than when it was seen', () => {
    let list = [session('a', 1)];
    const h = mount(() => useUnread('project-newer', list, null));
    expect(h.value(list[0]!)).toBe(false);
    list = [session('a', 2)];
    h.render();
    expect(h.value(list[0]!)).toBe(true);
    expect(stored.get('pantheon.unread.project-newer')).toContain(at(1));
  });

  it('keeps a manual unread mark until the session is opened again', () => {
    let list = [session('a', 1), session('b', 1)];
    let shown = 'a';
    const h = mount(() => useUnread('project-manual', list, shown));
    markUnread('project-manual', list[0]!);
    h.render();
    expect(h.value(list[0]!)).toBe(true);
    list = [session('a', 2), session('b', 1)];
    fire('focus');
    h.render();
    expect(h.value(list[0]!)).toBe(true);
    shown = 'b';
    h.render();
    expect(h.value(list[0]!)).toBe(true);
    shown = 'a';
    h.render();
    expect(h.value(list[0]!)).toBe(false);
  });
});
