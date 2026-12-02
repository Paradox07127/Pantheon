import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
import { noticeNeeds, noticeResult, toastManager } from '../../apps/web/src/components/Toast.js';
import { useShell } from '../../apps/web/src/store.js';
import { named, text } from './web-hook-host.js';
import { mountToastStore } from './web-toast-store.js';

const NOW = Date.UTC(2026, 10, 13, 9);

let mounted: ReturnType<typeof mountToastStore>;
const shell = useShell.getState();
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubGlobal('document', { activeElement: null });
  mounted = mountToastStore();
});
afterEach(() => {
  toastManager.close();
  mounted.stop();
  useShell.setState(shell);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const byClass = (name: string) =>
  mounted.items().filter((n) => String(n.props.className ?? '').split(' ')[0] === name);

describe('notice cards', () => {
  it('runs a button on a card and closes the card', () => {
    const allow = vi.fn();
    noticeNeeds({
      heading: 'payments-webhook',
      event: 'waiting for approval',
      actions: [{ label: 'Allow once', run: allow, primary: true }],
    });
    const [button] = mounted.items().filter((n) => n.type === 'button');
    button!.props.onClick();
    expect(allow).toHaveBeenCalledOnce();
    expect(mounted.shown()).toEqual([]);
  });

  it('opens where a result card points when the card is pressed', () => {
    const open = vi.fn();
    noticeResult({
      heading: 'refund-list',
      event: 'ready for review',
      tone: 'review',
      diff: { additions: 184, deletions: 0 },
      open,
    });
    expect(byClass('nc-mark').map((n) => n.props['data-mark'])).toEqual(['review']);
    const counts = named(mounted.tree(), 'DiffCounts');
    expect(counts.props).toEqual({ additions: 184, deletions: 0 });
    expect(text(counts)).toBe('+184 −0');
    const [hit] = byClass('nc-hit');
    expect(hit?.props['aria-label']).toBe('打开refund-list');
    hit!.props.onClick();
    expect(open).toHaveBeenCalledOnce();
    expect(mounted.shown()).toEqual([]);
  });
});
