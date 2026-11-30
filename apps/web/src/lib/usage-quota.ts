import type { QuotaWindow } from '@pantheon/domain';
import type { RuntimeStatus } from '@pantheon/protocol';
import { t } from '../i18n';

export const quotaWindowName = (window: string) => {
  if (window === 'five_hour')
    return t({ id: 'settings.harness.quota.fiveHour', defaultMessage: '5 hours' });
  if (window === 'seven_day')
    return t({ id: 'settings.harness.quota.sevenDay', defaultMessage: '7 days' });
  return window;
};

export const quotaUsed = (w: QuotaWindow) => Math.min(Math.max(w.used_percent, 0), 100);

interface RuntimeQuota {
  runtime: string;
  percent: number;
  top: QuotaWindow;
  windows: readonly QuotaWindow[];
}

export const runtimeQuotas = (statuses: readonly RuntimeStatus[]): RuntimeQuota[] =>
  statuses.flatMap((s) => {
    if (!s.quota?.windows.length) return [];
    const top = s.quota.windows.reduce((a, b) => (b.used_percent > a.used_percent ? b : a));
    return [
      {
        runtime: s.runtime,
        percent: Math.round(top.used_percent),
        top,
        windows: s.quota.windows,
      },
    ];
  });

export function quotaWindowText(w: QuotaWindow, now: number): string {
  const minutes = w.resets_at === undefined ? 0 : Math.ceil((w.resets_at - now) / 60_000);
  return minutes > 0
    ? t(
        {
          id: 'insights.quota.resets',
          defaultMessage:
            '{window} window, resets in {hours, plural, =0 {} other {# h }}{minutes} min',
        },
        {
          window: quotaWindowName(w.window),
          hours: Math.floor(minutes / 60),
          minutes: minutes % 60,
        },
      )
    : t(
        { id: 'insights.quota.window', defaultMessage: '{window} window' },
        { window: quotaWindowName(w.window) },
      );
}
