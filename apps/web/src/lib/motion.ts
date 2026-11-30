import { getLook } from '../data/layout';

export function reducedMotion(): boolean {
  const { motion } = getLook();
  if (motion !== 'system') return motion === 'reduced';
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
