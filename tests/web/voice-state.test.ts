import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, unmountAll } from './web-hook-host.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
import {
  insertVoiceText,
  useVoice,
  VOICE_IDLE,
  voiceReducer,
  type VoiceInput,
  type VoiceState,
} from '@/data/voice';
import type { VoiceEvent } from '@pantheon/protocol';
import { replayClock } from '@/data/step-replay';

const run = (inputs: VoiceInput[], from: VoiceState = VOICE_IDLE) =>
  inputs.reduce(voiceReducer, from);
const listening = () =>
  run([
    { type: 'start', at: 0 },
    { type: 'preparing', at: 10 },
    { type: 'ready', at: 100 },
  ]);

describe('voice state', () => {
  it('prepares after a start and listens from the ready event, keeping the progress', () => {
    const preparing = run([
      { type: 'start', at: 0 },
      { type: 'preparing', progress: 0.4, at: 5 },
    ]);
    expect(preparing.phase).toBe('preparing');
    expect(preparing.progress).toBe(0.4);
    const ready = voiceReducer(preparing, { type: 'ready', at: 100 });
    expect(ready.phase).toBe('listening');
    expect(ready.startedAt).toBe(100);
  });

  it('transcribes after a stop with the recording length, and ends on the final text', () => {
    const stopped = voiceReducer(listening(), { type: 'stop', at: 7100 });
    expect(stopped.phase).toBe('transcribing');
    expect(replayClock(stopped.endedAt! - stopped.startedAt!)).toBe('0:07');
    expect(voiceReducer(stopped, { type: 'final', text: 'done', at: 7200 })).toEqual(VOICE_IDLE);
  });
});

describe('inserting the text', () => {
  it('puts the text at the caret, replacing a selection, and moves the caret after it', () => {
    expect(insertVoiceText('修复这个', '解析器的', { start: 2, end: 2 })).toEqual({
      value: '修复解析器的这个',
      caret: 6,
    });
    expect(insertVoiceText('fix the bug', 'crash', { start: 8, end: 11 })).toEqual({
      value: 'fix the crash',
      caret: 13,
    });
  });
});

describe('voice hook', () => {
  let listener: ((event: VoiceEvent) => void) | null;
  let bridge: Record<string, any>;
  let keys: ((e: unknown) => void)[];
  const voice = (onText = vi.fn()) => mount(() => useVoice(onText));

  beforeEach(() => {
    listener = null;
    keys = [];
    bridge = {
      voiceAvailable: vi.fn(async () => true),
      voiceStart: vi.fn((_locale, next) => {
        listener = next;
      }),
      voiceStop: vi.fn(),
      voiceCancel: vi.fn(),
      voiceRetry: vi.fn(),
      openPrivacySettings: vi.fn(async () => ({ ok: true, value: null })),
    };
    vi.stubGlobal('window', {
      pantheon: bridge,
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        if (type === 'keydown') keys.push(fn);
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        if (type === 'keydown') keys = keys.filter((k) => k !== fn);
      },
    });
  });
  afterEach(() => {
    unmountAll();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('is unavailable without the desktop bridge and available when the bridge says so', async () => {
    vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
    expect((await voice().flush()).available).toBe(false);
    vi.stubGlobal('window', { pantheon: bridge, addEventListener() {}, removeEventListener() {} });
    expect((await voice().flush()).available).toBe(true);
  });

  it('hands the recognition to the composer started last, and lets only it stop or cancel it', () => {
    const a = voice();
    const b = voice();
    a.value.start();
    a.render();
    listener!({ type: 'ready' });
    a.render();
    b.value.start();
    b.render();
    listener!({ type: 'ready' });
    a.render();
    b.render();
    expect(a.value.state.phase).toBe('idle');
    expect(b.value.state.phase).toBe('listening');
    a.unmount();
    expect(bridge.voiceCancel).not.toHaveBeenCalled();
    b.value.stop();
    b.render();
    expect(bridge.voiceStop).toHaveBeenCalledTimes(1);
    expect(b.value.state.phase).toBe('transcribing');
  });

  it('cancels on Esc while recording and when the composer goes away', () => {
    const h = voice();
    h.value.start();
    h.render();
    listener!({ type: 'ready' });
    h.render();
    const esc = {
      key: 'Escape',
      isComposing: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    keys.forEach((k) => k(esc));
    h.render();
    expect(bridge.voiceCancel).toHaveBeenCalledTimes(1);
    expect(esc.stopPropagation).toHaveBeenCalled();
    expect(h.value.state.phase).toBe('idle');
    expect(keys).toEqual([]);
    h.value.start();
    h.render();
    h.unmount();
    expect(bridge.voiceCancel).toHaveBeenCalledTimes(2);
  });
});
