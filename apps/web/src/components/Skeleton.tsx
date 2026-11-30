import type { CSSProperties } from 'react';
import { useDelayed } from '../lib/use-delayed';
import './skeleton.css';

export function Skeleton({ className, style }: { className?: string; style?: CSSProperties }) {
  const shown = useDelayed(true);
  return (
    <span
      className={className ? `skel ${className}` : 'skel'}
      style={style}
      data-shown={shown || undefined}
      aria-hidden="true"
    />
  );
}
