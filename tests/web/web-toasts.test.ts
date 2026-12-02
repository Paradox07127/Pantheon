import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '../../apps/web/src/components/Toast.js';
import { mountToastStore } from './web-toast-store.js';

let mounted: ReturnType<typeof mountToastStore>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('document', { activeElement: null });
  mounted = mountToastStore();
});
afterEach(() => {
  mounted.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('toast layer', () => {
  it('dismisses a toast after five seconds', () => {
    toast({ title: 'Session archived' });
    vi.advanceTimersByTime(4999);
    expect(mounted.shown()).toEqual(['Session archived']);
    vi.advanceTimersByTime(1);
    expect(mounted.shown()).toEqual([]);
  });

  it('runs its one action and closes', () => {
    const run = vi.fn();
    toast({ title: 'Session archived', action: { label: 'Undo', run } });
    const [shown] = mounted.store.state.toasts;
    expect(shown!.actionProps?.children).toBe('Undo');
    shown!.actionProps?.onClick?.({} as never);
    expect(run).toHaveBeenCalledOnce();
    expect(mounted.shown()).toEqual([]);
  });
});
