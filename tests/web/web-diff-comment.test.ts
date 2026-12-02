import { afterEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { type HookHost, mount, nodes, unmountAll } from './web-hook-host.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
import { DiffFiles, type CommentedLine, type DiffRead } from '@/components/DiffReview';
import { t } from '@/i18n';
import { zh } from './i18n-setup.js';

const read = (lines: string[]): DiffRead => ({
  data: {
    files: [{ path: 'a.ts', additions: lines.length - 1, deletions: 0 }],
    patch: `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,${lines.length} @@\n${lines.join('\n')}\n`,
    truncated: false,
  },
  error: null,
  reload() {},
});
const props = (tree: ReactNode, test: (p: any) => boolean) =>
  nodes(tree)
    .map((n) => n.props)
    .filter(test);
const lineButton = (tree: ReactNode, line: number) =>
  props(
    tree,
    (p) =>
      p['aria-label'] ===
      t({ id: 'components.diff.commentLine', defaultMessage: '' }, { path: 'a.ts', line }),
  )[0];
const editors = (tree: ReactNode) =>
  props(tree, (p) => p['aria-label'] === zh('components.diff.commentLabel'));
const editor = (tree: ReactNode) => editors(tree)[0];
const sendButton = (tree: ReactNode) =>
  props(tree, (p) => p.children === zh('components.diff.comment') && 'disabled' in p)[0];

function open<T extends ReactNode>(h: HookHost<T>, line: number, text: string) {
  lineButton(h.value, line).onClick();
  h.render();
  editors(h.value)
    .find((p) => p.value === '')
    .onChange({ target: { value: text } });
  h.render();
}

afterEach(() => {
  unmountAll();
});

it("sends a draft for the line's current number after the diff shifts that line", async () => {
  const sent: CommentedLine[] = [];
  let diff = read([' keep', '+target line']);
  const h = mount(() =>
    DiffFiles({
      diff,
      onComment: async (at) => {
        sent.push(at);
        return true;
      },
    }),
  );
  open(h, 2, 'rename this');
  diff = read([' keep', '+inserted by agent', '+target line']);
  h.render();
  expect(sendButton(h.value).disabled).toBe(false);
  sendButton(h.value).onClick();
  await h.flush();
  expect(sent).toEqual([{ path: 'a.ts', line: 3, kind: 'add', text: 'target line' }]);
});
it('says in the box why a comment failed and keeps the draft', async () => {
  const h = mount(() =>
    DiffFiles({
      diff: read([' keep', '+one']),
      onComment: async () => {
        throw new Error('text too long');
      },
    }),
  );
  open(h, 2, 'first');
  sendButton(h.value).onClick();
  await h.flush();
  expect(editor(h.value).value).toBe('first');
  const alert = props(h.value, (p) => p.role === 'alert')[0];
  expect(alert.children).toBe('text too long');
  expect(sendButton(h.value).disabled).toBe(false);
});
