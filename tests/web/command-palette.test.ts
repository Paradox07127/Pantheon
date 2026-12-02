import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { WorkbenchSession } from '@pantheon/protocol';
import { HookHost, find, named, nodes, text } from './web-hook-host.js';
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { useId: 'palette' }),
);
import { CommandPalette } from '@/components/CommandPalette';
import { type PaletteItem } from '@/components/palette';
import { useShell } from '@/store';

const item = (id: string, group: PaletteItem['group'], label = id): PaletteItem => ({
  id,
  group,
  label,
  run: () => {},
});
const session = (id: string, state: string) =>
  ({ id, state, title: id, runtime: 'claude' }) as unknown as WorkbenchSession;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
type Props = Parameters<typeof CommandPalette>[0];

const NO_ITEMS: PaletteItem[] = [];

function mount(props: Partial<Props>) {
  vi.stubGlobal('document', { getElementById: () => null, activeElement: null });
  const given: Props = { open: true, onOpenChange() {}, items: NO_ITEMS, ...props };
  const h = new HookHost(() => {
    const tree = CommandPalette(given);
    const body = named(tree, 'PaletteBody');
    return { tree, body: (body.type as (props: unknown) => ReactNode)(body.props) };
  });
  h.render();
  const input = () => find(h.value.body, (n) => n.type === 'input');
  const type = (value: string) => {
    input().props.onChange({ target: { value } });
    h.render();
  };
  const key = (k: string) => {
    input().props.onKeyDown({ key: k, nativeEvent: { isComposing: false }, preventDefault() {} });
    h.render();
  };
  const all = () => nodes(h.value.body);
  const options = () => all().filter((n) => n.props.role === 'option');
  return { h, input, type, key, all, options };
}

const classed = (n: ReactElement<any>, name: string) =>
  typeof n.props.className === 'string' && n.props.className.split(' ').includes(name);

describe('command palette', () => {
  describe('files', () => {
    const bridge = () => ({
      query: vi.fn(async () => ({ ok: true, value: ['web/refunds/RefundList.tsx'] })),
      openFile: vi.fn(async () => ({ ok: true, value: null })),
    });

    it('searches the project 150ms after typing stops, keeps the last files meanwhile and opens one', async () => {
      vi.useFakeTimers();
      const pantheon = bridge();
      vi.stubGlobal('window', { pantheon });
      const p = mount({ fileSearch: { projectId: 'p1', root: '/repo' } });
      expect(pantheon.query).not.toHaveBeenCalled();
      p.type('refund');
      vi.advanceTimersByTime(149);
      expect(pantheon.query).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(pantheon.query).toHaveBeenCalledWith('files.search', {
        project_id: 'p1',
        q: 'refund',
      });
      await p.h.flush();
      const row = () => p.options()[0]!;
      expect(text(nodes(row()).find((n) => classed(n, 'cmdk-lb'))!)).toBe('RefundList.tsx');
      const folder = nodes(row()).find((n) => classed(n, 'cmdk-sub'))!;
      expect(text(folder)).toBe('web/refunds');
      expect(classed(folder, 'mono')).toBe(true);
      p.type('refundl');
      expect(p.options()).toHaveLength(1);
      p.key('Enter');
      expect(pantheon.openFile).toHaveBeenCalledWith({
        path: 'web/refunds/RefundList.tsx',
        base: '/repo',
      });
    });
  });

  it('opens the selected session beside the current one on ⌘↵, and runs any other item', () => {
    const openSplit = vi.fn();
    const shell = useShell.getState();
    useShell.setState({ openSplit });
    const run = vi.fn();
    const onOpenChange = vi.fn();
    const p = mount({
      items: [
        { ...item('s1', 'session'), session: session('s1', 'idle') },
        { ...item('a1', 'action'), run },
      ],
      onOpenChange,
    });
    const split = () =>
      p.input().props.onKeyDown({
        key: 'Enter',
        metaKey: true,
        ctrlKey: true,
        nativeEvent: { isComposing: false },
        preventDefault() {},
      });
    split();
    expect(openSplit).toHaveBeenCalledWith('s1');
    expect(onOpenChange).toHaveBeenCalledWith(false);
    p.key('ArrowDown');
    split();
    expect(run).toHaveBeenCalledOnce();
    expect(openSplit).toHaveBeenCalledOnce();
    useShell.setState(shell);
  });
});
