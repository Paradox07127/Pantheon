import type { CSSProperties } from 'react';

export function projectColor(id: string): string {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `var(--series-${(hash % 6) + 1})`;
}

export function ProjectMonogram({ id, name }: { id: string; name: string }) {
  return (
    <span className="pmono" aria-hidden style={{ '--pmono': projectColor(id) } as CSSProperties}>
      {([...name.trim()][0] ?? '').toUpperCase()}
    </span>
  );
}
