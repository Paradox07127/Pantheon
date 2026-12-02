import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast, toastManager } from '../../apps/web/src/components/Toast.js';
import { text } from './web-hook-host.js';
import { mountToastStore } from './web-toast-store.js';

let mounted: ReturnType<typeof mountToastStore>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('document', { activeElement: null });
  mounted = mountToastStore();
});
afterEach(() => {
  toastManager.close();
  mounted.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const byClass = (name: string) => mounted.items().filter((n) => n.props.className === name);

describe('toast stack', () => {
  it('shows three toasts and folds the rest into a count', () => {
    for (const title of ['one', 'two', 'three', 'four', 'five']) toast({ title });
    expect(mounted.shown()).toEqual(['five', 'four', 'three']);
    expect(byClass('btn sm toast-more').map(text)).toEqual(['还有 2 条']);
  });

  it('keeps a failure for ten seconds and what needs the user until it is handled', () => {
    toast({ title: 'Saved' });
    toast({ title: 'Could not save', kind: 'failure' });
    toast({ title: 'Approve the command', kind: 'needs' });
    vi.advanceTimersByTime(5000);
    expect(mounted.shown()).toEqual(['Approve the command', 'Could not save']);
    vi.advanceTimersByTime(5000);
    expect(mounted.shown()).toEqual(['Approve the command']);
    vi.advanceTimersByTime(60_000);
    expect(mounted.shown()).toEqual(['Approve the command']);
  });
});

describe('modal scrims under the toast stack', () => {
  it('has every modal scrim mark the root', () => {
    const src = path.resolve(import.meta.dirname, '../../apps/web/src');
    const backdrops = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.tsx'))
      .flatMap((file) =>
        [...readFileSync(path.join(src, file), 'utf8').matchAll(/<\w+\.Backdrop\b[^>]*>/g)]
          .map(([tag]) => tag)
          .filter((tag) => /className="[\w-]+-scrim"/.test(tag))
          .map((tag) => `${file}: ${tag}`),
      );
    expect(backdrops.length).toBeGreaterThan(10);
    expect(backdrops.filter((tag) => !tag.includes('ref={scrimFlag}'))).toEqual([]);
  });
});
