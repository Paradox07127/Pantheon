import { useEffect, useState } from 'react';
import { currentLocale, t } from '../i18n';

const SECOND = 1000;
export const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export function durationText(ms: number): string {
  const at = Math.max(0, ms);
  if (at < SECOND) return t({ id: 'lib.time.underSecond', defaultMessage: '<1s' });
  if (at < MINUTE)
    return t(
      { id: 'lib.time.seconds', defaultMessage: '{seconds}s' },
      { seconds: Math.floor(at / SECOND) },
    );
  if (at < 10 * MINUTE) {
    const minutes = Math.floor(at / MINUTE);
    const seconds = Math.floor((at % MINUTE) / SECOND);
    return seconds
      ? t(
          { id: 'lib.time.minutesSeconds', defaultMessage: '{minutes}m {seconds}s' },
          { minutes, seconds },
        )
      : t({ id: 'lib.time.minutes', defaultMessage: '{minutes}m' }, { minutes });
  }
  if (at < HOUR)
    return t(
      { id: 'lib.time.minutes', defaultMessage: '{minutes}m' },
      { minutes: Math.floor(at / MINUTE) },
    );
  if (at < DAY) {
    const hours = Math.floor(at / HOUR);
    const minutes = Math.floor((at % HOUR) / MINUTE);
    return minutes
      ? t(
          { id: 'lib.time.hoursMinutes', defaultMessage: '{hours}h {minutes}m' },
          { hours, minutes },
        )
      : t({ id: 'lib.time.hours', defaultMessage: '{hours}h' }, { hours });
  }
  const days = Math.floor(at / DAY);
  const hours = Math.floor((at % DAY) / HOUR);
  return hours
    ? t({ id: 'lib.time.daysHours', defaultMessage: '{days}d {hours}h' }, { days, hours })
    : t({ id: 'lib.time.days', defaultMessage: '{days}d' }, { days });
}

export function ageParts(ms: number): { unit: 'now' | 'minute' | 'hour' | 'day'; count: number } {
  if (ms < MINUTE) return { unit: 'now', count: 0 };
  if (ms < HOUR) return { unit: 'minute', count: Math.floor(ms / MINUTE) };
  if (ms < DAY) return { unit: 'hour', count: Math.floor(ms / HOUR) };
  return { unit: 'day', count: Math.floor(ms / DAY) };
}

const CLOCK = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const;

const formats = new Map<string, Intl.DateTimeFormat>();
function dateFormat(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const locale = currentLocale();
  const key = `${locale} ${JSON.stringify(options)}`;
  let format = formats.get(key);
  if (!format) formats.set(key, (format = new Intl.DateTimeFormat(locale, options)));
  return format;
}

export function clockText(at: number, opts?: { seconds?: boolean }): string {
  return dateFormat({
    ...CLOCK,
    ...(opts?.seconds ? { second: '2-digit' } : {}),
  }).format(at);
}

export function stampText(at: number): string {
  return dateFormat({ month: '2-digit', day: '2-digit', ...CLOCK }).format(at);
}

export function clockDayText(at: number, now: number): string {
  const today = new Date(at).toDateString() === new Date(now).toDateString();
  return dateFormat({ ...(today ? {} : { month: 'short', day: 'numeric' }), ...CLOCK }).format(at);
}

export function localInputText(at: number, opts?: { seconds?: boolean }): string {
  return new Date(at - new Date(at).getTimezoneOffset() * MINUTE)
    .toISOString()
    .slice(0, opts?.seconds ? 19 : 16);
}

export function shortDateText(at: number | Date): string {
  return dateFormat({ month: 'short', day: 'numeric' }).format(at);
}

export function dayText(at: number, now: number, opts?: { time?: boolean }): string {
  const day = new Date(at);
  const today = new Date(now);
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day.toDateString() === today.toDateString())
    return opts?.time ? clockText(at) : t({ id: 'lib.time.today', defaultMessage: 'Today' });
  if (day.toDateString() === yesterday.toDateString())
    return opts?.time
      ? t(
          { id: 'lib.time.yesterdayAt', defaultMessage: 'Yesterday {time}' },
          { time: clockText(at) },
        )
      : t({ id: 'lib.time.yesterday', defaultMessage: 'Yesterday' });
  return dateFormat({
    ...(day.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }),
    month: 'short',
    day: 'numeric',
    ...(opts?.time ? CLOCK : {}),
  }).format(at);
}

export const whenText = (at: number): string => dayText(at, Date.now(), { time: true });

export function ageText(created_at: number, now: number): string {
  const ms = Math.max(0, now - created_at);
  if (ms < MINUTE) return t({ id: 'data.age.justNow', defaultMessage: 'just now' });
  if (ms < HOUR)
    return t(
      { id: 'data.age.minutes', defaultMessage: '{count}min' },
      { count: Math.floor(ms / MINUTE) },
    );
  if (ms < DAY)
    return t(
      { id: 'data.age.hours', defaultMessage: '{count}h' },
      { count: Math.floor(ms / HOUR) },
    );
  if (ms < 30 * DAY)
    return t({ id: 'data.age.days', defaultMessage: '{count}d' }, { count: Math.floor(ms / DAY) });
  return t(
    { id: 'data.age.months', defaultMessage: '{count}mo' },
    { count: Math.floor(ms / (30 * DAY)) },
  );
}

export function useNow(interval = 1000, on = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const id = setInterval(() => setNow(Date.now()), interval);
    return () => clearInterval(id);
  }, [interval, on]);
  return now;
}

export function useMidnights(): number {
  const [midnights, setMidnights] = useState(0);
  useEffect(() => {
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const timer = setTimeout(() => setMidnights((n) => n + 1), next.getTime() - now.getTime());
    return () => clearTimeout(timer);
  }, [midnights]);
  return midnights;
}
