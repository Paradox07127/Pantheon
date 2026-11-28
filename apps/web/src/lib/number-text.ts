import { currentLocale } from '../i18n';

/** An integer or decimal with the interface language's digit grouping. */
export function numberText(n: number): string {
  return new Intl.NumberFormat(currentLocale()).format(n);
}

/** A share (0.5 is 50%) with at most one decimal. */
export function percentText(share: number): string {
  return new Intl.NumberFormat(currentLocale(), {
    style: 'percent',
    maximumFractionDigits: 1,
  }).format(share);
}

export function tokenText(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(Math.round(n));
}

/** `tokenText` rounded down, for a count that is only a lower bound. */
export function tokenFloorText(n: number): string {
  if (n >= 1e6) return `${(Math.floor(n / 1e5) / 10).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1e3) return `${Math.floor(n / 1e3)}k`;
  return String(Math.floor(n));
}

export function usdText(value: number | null): string {
  return value == null ? '—' : `$${value.toFixed(2)}`;
}
