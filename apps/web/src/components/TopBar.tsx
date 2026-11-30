import type { ReactNode } from 'react';

interface TopBarProps {
  title: string;
  count?: number;
  countLabel?: string;
  children?: ReactNode;
}

export function TopBar({ title, count, countLabel, children }: TopBarProps) {
  return (
    <header className="tb">
      <h1>{title}</h1>
      {count !== undefined && (
        <span className="tb-ct" role={countLabel ? 'img' : undefined} aria-label={countLabel}>
          {count}
        </span>
      )}
      {children}
    </header>
  );
}
