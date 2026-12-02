import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { MemoryDirectory, MemoryItem } from '@pantheon/domain';
import { HookHost, find, named, nodes, text, mount, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({
  directory: null as any,
  read: {} as Record<string, unknown>,
  refresh: () => {},
}));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector({ status: { state: 'live' }, events: [] }), {
    getState: () => ({ refresh: mock.refresh }),
  }),
}));
vi.mock('@/data/memory', () => ({
  useMemoryQuery: () => ({
    data: mock.directory,
    loading: false,
    error: null,
    reload() {},
    ...mock.read,
  }),
}));
import { Menu } from '@/components/Menu';
import {
  NewMemoryDialog,
  saveMemory,
  type MemoryProposal,
  type SaveOptions,
} from '@/screens/memory/NewMemoryDialog';
import { zh } from './i18n-setup.js';

const SIGNATURE = 'a'.repeat(64);
const directory = (): Partial<MemoryDirectory> => ({
  signature: SIGNATURE,
  records: [
    {
      id: 'memory-store',
      revision: 1,
      key: 'store',
      title: 'Keys live in the store',
      summary: '',
      tags: [],
      kind: 'decision',
      state: 'active',
      authority: 'user',
      created_at: 1,
      indexed: true,
      bytes: 10,
    },
    {
      id: 'memory-rewritten',
      revision: 1,
      key: 'retry',
      title: 'Retry with backoff',
      summary: '',
      tags: [],
      kind: 'note',
      state: 'active',
      authority: 'user',
      created_at: 1,
      indexed: true,
      bytes: 10,
    },
  ],
  facets: { tags: [] },
});

beforeEach(() => {
  mock.directory = directory();
  mock.read = {};
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

/** The form inside the open dialog, mounted on its own host. */
function open(props: Partial<Parameters<typeof NewMemoryDialog>[0]> = {}) {
  const onSubmit = vi.fn(
    async (_input: MemoryProposal, _confirm: boolean, _options: SaveOptions) => ({
      ok: true as const,
      id: 'memory-new',
    }),
  );
  const onOpenChange = vi.fn();
  const dialog = mount(() =>
    NewMemoryDialog({ open: true, projectId: 'project-a', onOpenChange, onSubmit, ...props }),
  );
  const form = named(dialog.value, 'MemoryForm');
  const h = mount(() => (form.type as (p: object) => ReactElement<any>)(form.props));
  return { dialog, h, onSubmit: (props.onSubmit as typeof onSubmit) ?? onSubmit, onOpenChange };
}
const labelled = (h: HookHost<any>, label: string) =>
  find(h.value, (n) => n.props['aria-label'] === label);
const button = (h: HookHost<any>, label: string) =>
  find(
    h.value,
    (n) =>
      (n.type === 'button' || /\bbtn\b/.test(n.props.className ?? '')) &&
      text(n.props.children).includes(label),
  );
const menu = (h: HookHost<any>, label: string) =>
  find(h.value, (n) => n.type === Menu && n.props.label === label);
function type(h: HookHost<any>, label: string, value: string) {
  labelled(h, label).props.onChange({ target: { value } });
  h.render();
}
function press(h: HookHost<any>, label: string) {
  button(h, label).props.onClick();
  h.render();
}
function enter(h: HookHost<any>, label: string, value: string) {
  type(h, label, value);
  labelled(h, label).props.onKeyDown({
    key: 'Enter',
    preventDefault() {},
    stopPropagation() {},
    nativeEvent: {},
  });
  h.render();
}

describe('the new memory dialog', () => {
  it('records a decision with its tags and sources and confirms it', async () => {
    const { h, onSubmit, onOpenChange } = open();
    expect(labelled(h, zh('memory.new.kind')).props.value).toBe('decision');
    type(h, zh('memory.new.title'), 'Retry with backoff');
    type(h, zh('memory.new.summary'), 'Six tries');
    type(h, zh('memory.new.text'), 'Double the wait each time.');
    type(h, zh('memory.new.key'), 'webhook-retry');
    press(h, zh('memory.new.addTag'));
    enter(h, zh('memory.new.tagInput'), 'refunds');
    press(h, zh('memory.new.addSource'));
    enter(h, zh('memory.new.sourceInput'), 'src/webhooks/retry.ts');
    press(h, zh('memory.new.addSource'));
    enter(h, zh('memory.new.sourceInput'), 'https://docs.example.com/retries');
    expect(text(labelled(h, '去掉标签 refunds').props.children)).toBe('refunds');
    expect(labelled(h, '去掉来源 src/webhooks/retry.ts').type).toBe('button');
    press(h, zh('memory.new.confirm'));
    await h.flush();
    expect(onSubmit).toHaveBeenCalledWith(
      {
        project_id: 'project-a',
        key: 'webhook-retry',
        kind: 'decision',
        title: 'Retry with backoff',
        summary: 'Six tries',
        tags: ['refunds'],
        references: [
          { kind: 'file', uri: 'src/webhooks/retry.ts' },
          { kind: 'url', uri: 'https://docs.example.com/retries' },
        ],
        text: 'Double the wait each time.',
        dependencies: [],
        based_on: SIGNATURE,
      },
      true,
      {},
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('rewrites an entry with its text, sources and expiry carried over', async () => {
    const original: MemoryItem = {
      id: 'memory-rewritten',
      revision: 2,
      project_id: 'project-a',
      key: 'retry',
      title: 'Retry with backoff',
      summary: 'Six tries',
      tags: ['refunds'],
      references: [{ kind: 'file', uri: 'src/retry.ts', root: 0, content_hash: 'f'.repeat(64) }],
      kind: 'note',
      state: 'active',
      authority: 'user',
      author: 'user',
      body_hash: 'b'.repeat(64),
      dependencies: ['memory-store'],
      based_on: SIGNATURE,
      created_at: 1,
      expires_at: new Date(2026, 11, 2).getTime(),
      text: 'Double the wait each time.',
    };
    const { dialog, h, onSubmit } = open({ original });
    expect(
      find(dialog.value, (n) => n.props['aria-label'] === zh('memory.new.rewrite')),
    ).toBeTruthy();
    expect(labelled(h, zh('memory.new.title')).props.value).toBe('Retry with backoff');
    expect(labelled(h, zh('memory.new.key')).props.value).toBe('retry');
    expect(text(button(h, '到期').props.children)).toContain('12月1日');
    // The version being replaced is no candidate for what the new one rests on.
    expect(
      nodes(menu(h, zh('memory.new.dependencies')).props.children).some(
        (n) => text(n.props.children) === 'Retry with backoff',
      ),
    ).toBe(false);
    type(h, zh('memory.new.text'), 'Double the wait, at most six times.');
    press(h, zh('memory.new.saveDraft'));
    await h.flush();
    expect(onSubmit).toHaveBeenCalledWith(
      {
        project_id: 'project-a',
        key: 'retry',
        kind: 'note',
        title: 'Retry with backoff',
        summary: 'Six tries',
        tags: ['refunds'],
        references: [{ kind: 'file', uri: 'src/retry.ts', root: 0 }],
        text: 'Double the wait, at most six times.',
        dependencies: ['memory-store'],
        expires_at: new Date(2026, 11, 2).getTime(),
        based_on: SIGNATURE,
      },
      false,
      {},
    );
  });
});

describe('saving a memory', () => {
  const input = {
    project_id: 'project-a',
    key: 'k',
    kind: 'decision' as const,
    text: 'Body',
    dependencies: [],
  };
  it('proposes a draft, and commits it when confirming', async () => {
    const command = vi.fn(async (c: any) =>
      c.type === 'memory.propose'
        ? { ok: true, value: { id: 'memory-new', revision: 1 } }
        : { ok: true, value: { id: 'memory-new', revision: 2 } },
    );
    vi.stubGlobal('window', { pantheon: { command } });
    expect(await saveMemory(input, false)).toEqual({ ok: true, id: 'memory-new' });
    expect(command.mock.calls.map(([c]) => c.type)).toEqual(['memory.propose']);
    command.mockClear();
    expect(await saveMemory(input, true)).toEqual({ ok: true, id: 'memory-new' });
    expect(command.mock.calls.map(([c]) => [c.type, c.input, c.expected_revision])).toEqual([
      ['memory.propose', input, null],
      ['memory.commit', { memory_id: 'memory-new' }, 1],
    ]);
  });
});
