import { useEffect } from 'react';
import { onMac } from './shortcuts';

const HOLD_MS = 400;

export function holdModifier(): () => void {
  const modifier = onMac() ? 'Meta' : 'Control';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
    delete document.body.dataset.cmd;
  };
  const down = (e: KeyboardEvent) => {
    if (e.key !== modifier) {
      clearTimeout(timer);
      timer = undefined;
      return;
    }
    if (timer !== undefined || document.body.dataset.cmd) return;
    timer = setTimeout(() => {
      timer = undefined;
      document.body.dataset.cmd = 'held';
    }, HOLD_MS);
  };
  const up = (e: KeyboardEvent) => {
    if (e.key === modifier) clear();
  };
  window.addEventListener('keydown', down);
  window.addEventListener('keyup', up);
  window.addEventListener('blur', clear);
  return () => {
    clear();
    window.removeEventListener('keydown', down);
    window.removeEventListener('keyup', up);
    window.removeEventListener('blur', clear);
  };
}

export const useHeldModifier = () => useEffect(holdModifier, []);
