import type { CSSProperties } from 'react';

/** One of the six series colours, the same for a project every time. */
export function projectColor(id: string): string {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `var(--series-${(hash % 6) + 1})`;
}

/** The project's first letter on its colour. */
export function ProjectMonogram({ id, name }: { id: string; name: string }) {
  return (
    <span className="pmono" aria-hidden style={{ '--pmono': projectColor(id) } as CSSProperties}>
      {([...name.trim()][0] ?? '').toUpperCase()}
    </span>
  );
}
