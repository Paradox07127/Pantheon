import { useEffect, useRef, useState } from 'react';
import type { BridgeResult, DesktopBridge } from '@pantheon/protocol';
import { currentLocale } from '../i18n';
import { useDelayed } from '../lib/use-delayed';
import { failureText, useNow } from './needs-you';
import { ipcFailed } from './workbench-sessions';

export type VoiceEvent = Parameters<Parameters<DesktopBridge['voiceStart']>[1]>[0];

export const VOICE_BARS = 28;
export const VOICE_SILENCE_LEVEL = 0.01;
export const VOICE_SILENCE_MS = 2000;
export const VOICE_NO_TEXT_MS = 60_000;
const VOICE_PREPARING_DELAY_MS = 400;
const VOICE_LEVEL_FULL = 0.2;

type VoicePhase =
  | 'idle'
  | 'preparing'
  | 'listening'
  | 'silent'
  | 'transcribing'
  | 'denied'
  | 'failed'
  | 'unavailable';

export interface VoiceState {
  phase: VoicePhase;
  denied: 'microphone' | 'speech' | null;
  progress: number | null;
  levels: readonly number[];
  startedAt: number | null;
  endedAt: number | null;
  quietSince: number | null;
  partial: string;
  settingsError: string | null;
}

type VoiceAction =
  | { type: 'start' }
  | { type: 'stop' }
  | { type: 'cancel' }
  | { type: 'retry' }
  | { type: 'settings_failed'; message: string };

export type VoiceInput = (VoiceEvent | VoiceAction) & { at: number };

export const VOICE_IDLE: VoiceState = {
  phase: 'idle',
  denied: null,
  progress: null,
  levels: [],
  startedAt: null,
  endedAt: null,
  quietSince: null,
  partial: '',
  settingsError: null,
};

const recording = (state: VoiceState) => state.phase === 'listening' || state.phase === 'silent';

export function voiceReducer(state: VoiceState, input: VoiceInput): VoiceState {
  switch (input.type) {
    case 'start':
      return { ...VOICE_IDLE, phase: 'preparing' };
    case 'cancel':
      return VOICE_IDLE;
    case 'preparing':
      return state.phase === 'preparing' ? { ...state, progress: input.progress ?? null } : state;
    case 'ready':
      return state.phase === 'preparing'
        ? { ...state, phase: 'listening', startedAt: input.at, quietSince: input.at }
        : state;
    case 'level': {
      if (!recording(state)) return state;
      const quietSince =
        input.value >= VOICE_SILENCE_LEVEL ? input.at : (state.quietSince ?? input.at);
      return {
        ...state,
        levels: [...state.levels, input.value].slice(-VOICE_BARS),
        quietSince,
        phase: input.at - quietSince >= VOICE_SILENCE_MS ? 'silent' : 'listening',
      };
    }
    case 'partial':
      return recording(state) || state.phase === 'transcribing'
        ? { ...state, partial: input.text }
        : state;
    case 'stop':
      return recording(state) ? { ...state, phase: 'transcribing', endedAt: input.at } : state;
    case 'final':
      return VOICE_IDLE;
    case 'error': {
      if (state.phase === 'idle') return state;
      const ended = {
        ...state,
        endedAt: state.endedAt ?? (state.startedAt === null ? null : input.at),
      };
      if (input.code === 'microphone_denied')
        return { ...ended, phase: 'denied', denied: 'microphone' };
      if (input.code === 'speech_denied') return { ...ended, phase: 'denied', denied: 'speech' };
      return { ...ended, phase: input.code };
    }
    case 'retry':
      return state.phase === 'failed' ? { ...state, phase: 'transcribing' } : state;
    case 'settings_failed':
      return state.phase === 'denied' ? { ...state, settingsError: input.message } : state;
  }
}

export function voiceLevel(value: number): number {
  return Math.min(1, Math.sqrt(Math.max(0, value) / VOICE_LEVEL_FULL));
}

export function voiceClock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

const LATIN_END = /[\p{Script=Latin}0-9.,;:!?]$/u;
const LATIN_START = /^[\p{Script=Latin}0-9]/u;

export function insertVoiceText(
  value: string,
  text: string,
  caret: { start: number; end: number } | null,
): { value: string; caret: number } {
  const before = value.slice(0, caret?.start ?? value.length);
  const after = value.slice(caret?.end ?? value.length);
  const lead = LATIN_END.test(before) && LATIN_START.test(text) ? ' ' : '';
  const trail = LATIN_START.test(after) && LATIN_END.test(text) ? ' ' : '';
  const put = `${lead}${text}${trail}`;
  return { value: before + put + after, caret: before.length + lead.length + text.length };
}

const voiceSettingsListeners = new Set<() => void>();

let voiceOwner: { reset: () => void } | null = null;

export function voiceSettingsChanged() {
  voiceSettingsListeners.forEach((listener) => listener());
}

export function useVoice(onText: (text: string) => void) {
  const [state, setState] = useState<VoiceState>(VOICE_IDLE);
  const [available, setAvailable] = useState(false);
  const [settingsRevision, setSettingsRevision] = useState(0);
  const run = useRef(0);
  const current = useRef(state);
  current.current = state;
  const handText = useRef(onText);
  handText.current = onText;
  const dispatch = (input: VoiceInput) => setState((s) => voiceReducer(s, input));
  const owner = useRef({
    reset: () => {
      run.current++;
      dispatch({ type: 'cancel', at: Date.now() });
    },
  }).current;
  const owns = () => voiceOwner === owner;
  const active = state.phase !== 'idle';
  const ticking = recording(state);
  useNow(1000, ticking);
  const slow = useDelayed(state.phase === 'preparing', VOICE_PREPARING_DELAY_MS);

  useEffect(() => {
    const listener = () => setSettingsRevision((n) => n + 1);
    voiceSettingsListeners.add(listener);
    return () => {
      voiceSettingsListeners.delete(listener);
    };
  }, []);

  useEffect(() => {
    let shown = true;
    void window.pantheon?.voiceAvailable?.().then(
      (yes) => {
        if (shown) setAvailable(yes);
      },
      () => {},
    );
    return () => {
      shown = false;
    };
  }, [settingsRevision]);

  useEffect(
    () => () => {
      if (current.current.phase === 'idle') return;
      cancel();
    },
    [],
  );

  useEffect(() => {
    if (!ticking) return;
    const timer = setTimeout(stop, VOICE_NO_TEXT_MS);
    return () => clearTimeout(timer);
  }, [ticking, state.partial]);

  function start() {
    const bridge = window.pantheon;
    if (!bridge) return;
    if (voiceOwner && !owns()) voiceOwner.reset();
    voiceOwner = owner;
    const id = ++run.current;
    dispatch({ type: 'start', at: Date.now() });
    bridge.voiceStart(currentLocale(), (event) => {
      if (run.current !== id) return;
      if (event.type === 'final' && event.text.trim() !== '') handText.current(event.text.trim());
      dispatch({ ...event, at: Date.now() });
    });
  }

  function stop() {
    dispatch({ type: 'stop', at: Date.now() });
    if (owns()) window.pantheon?.voiceStop();
  }

  function cancel() {
    owner.reset();
    if (!owns()) return;
    voiceOwner = null;
    window.pantheon?.voiceCancel();
  }

  function retry() {
    if (current.current.startedAt === null) return start();
    dispatch({ type: 'retry', at: Date.now() });
    if (owns()) window.pantheon?.voiceRetry();
  }

  async function openSettings() {
    const bridge = window.pantheon;
    const pane = current.current.denied;
    if (!bridge || pane === null) return;
    const result: BridgeResult<null> = await bridge.openPrivacySettings(pane).catch(ipcFailed);
    if (!result.ok)
      dispatch({ type: 'settings_failed', message: failureText(result.error), at: Date.now() });
  }

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [active]);

  return { state, available, slow, start, stop, cancel, retry, openSettings };
}
