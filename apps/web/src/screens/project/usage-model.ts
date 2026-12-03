import type { LandingRecord, RoleUsage, SessionRole } from '@pantheon/domain';
import type { ProjectUsageDaily } from '@pantheon/protocol';
import { t } from '../../i18n';

export const ROLES: readonly SessionRole[] = [
  'user',
  'conductor',
  'spawned',
  'reviewer',
  'baseline',
  'story',
];

export const ROLE_LABEL: Record<SessionRole, string> = {
  get user() {
    return t({ id: 'project.usage.role.user', defaultMessage: 'Your sessions' });
  },
  get conductor() {
    return t({ id: 'project.usage.role.conductor', defaultMessage: 'Main agent' });
  },
  get spawned() {
    return t({
      id: 'project.usage.role.spawned',
      defaultMessage: 'Sessions the main agent started',
    });
  },
  get reviewer() {
    return t({ id: 'project.usage.role.reviewer', defaultMessage: 'Review' });
  },
  get baseline() {
    return t({ id: 'project.usage.role.baseline', defaultMessage: 'Baseline' });
  },
  get story() {
    return t({ id: 'project.usage.role.story', defaultMessage: 'Change story' });
  },
};

export const roleColor = (role: SessionRole): string => `var(--series-${ROLES.indexOf(role) + 1})`;

type RoleTokens = Pick<
  RoleUsage,
  'role' | 'input_tokens' | 'cached_input_tokens' | 'output_tokens'
>;

interface RoleBar<R extends RoleTokens> {
  role: SessionRole;
  label: string;
  input: number;
  output: number;
  cached: number;
  row: R;
}

const tokens = (row: Pick<RoleUsage, 'input_tokens' | 'output_tokens'>) =>
  row.input_tokens + row.output_tokens;

export function roleBars<R extends RoleTokens>(rows: readonly R[]): RoleBar<R>[] {
  const max = Math.max(0, ...rows.map(tokens));
  return rows
    .slice()
    .sort((a, b) => tokens(b) - tokens(a) || ROLES.indexOf(a.role) - ROLES.indexOf(b.role))
    .map((row) => ({
      role: row.role,
      label: ROLE_LABEL[row.role],
      input: max ? row.input_tokens / max : 0,
      output: max ? row.output_tokens / max : 0,
      cached: row.input_tokens ? Math.min(1, (row.cached_input_tokens ?? 0) / row.input_tokens) : 0,
      row,
    }));
}

export type UsageMetric = 'tokens' | 'turns';

const metricValue = (row: RoleUsage, metric: UsageMetric): number =>
  metric === 'tokens' ? tokens(row) : row.turns;

interface StackPart {
  role: SessionRole;
  value: number;
}

export interface StackDay {
  day: string;
  parts: StackPart[];
  total: number;
}

export function dailyStack(daily: ProjectUsageDaily, metric: UsageMetric): StackDay[] {
  return daily.days.map(({ date, roles }) => {
    const parts = ROLES.flatMap((role): StackPart[] => {
      const row = roles.find((r) => r.role === role);
      const value = row ? metricValue(row, metric) : 0;
      return value > 0 ? [{ role, value }] : [];
    });
    return { day: date, parts, total: parts.reduce((sum, p) => sum + p.value, 0) };
  });
}

export const ROLE_HATCH: ReadonlySet<SessionRole> = new Set(['spawned']);

interface UsageKpis {
  tokens: number;
  change: number | null;
  bars: number[];
  cacheShare: number | null;
  landed: number | null;
}

const dayTokens = (day: ProjectUsageDaily['days'][number]) =>
  day.roles.reduce((sum, row) => sum + tokens(row), 0);

const localStart = (date: string) => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y!, m! - 1, d!).getTime();
};

export function usageKpis(
  daily: ProjectUsageDaily,
  landings: readonly Pick<LandingRecord, 'state' | 'ended_at'>[] | null,
  days: number,
): UsageKpis {
  const current = daily.days.slice(-days);
  const previous = daily.days.slice(0, -days).slice(-days);
  const bars = current.map(dayTokens);
  const total = bars.reduce((sum, v) => sum + v, 0);
  const before = previous.reduce((sum, d) => sum + dayTokens(d), 0);
  const cached = current.flatMap((d) => d.roles).filter((r) => r.cached_input_tokens != null);
  const input = cached.reduce((sum, r) => sum + r.input_tokens, 0);
  const from = current[0] ? localStart(current[0].date) : Infinity;
  return {
    tokens: total,
    change: before > 0 ? (total - before) / before : null,
    bars,
    cacheShare:
      input > 0 ? cached.reduce((sum, r) => sum + (r.cached_input_tokens ?? 0), 0) / input : null,
    landed: landings
      ? landings.filter((r) => r.state === 'landed' && r.ended_at >= from).length
      : null,
  };
}

export const unreportedTurns = (daily: ProjectUsageDaily): number =>
  daily.days.reduce(
    (sum, day) => sum + day.roles.reduce((n, row) => n + row.turns_without_usage, 0),
    0,
  );

export function niceScale(max: number): { max: number; step: number } {
  if (max <= 0) return { max: 4, step: 1 };
  const raw = max / 4;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const nm = raw / mag;
  const step = Math.max(1, Math.round((nm <= 1 ? 1 : nm <= 2 ? 2 : nm <= 5 ? 5 : 10) * mag));
  return { max: Math.ceil(max / step - 1e-9) * step, step };
}

export function scaleSteps(scale: { max: number; step: number }): number[] {
  const values: number[] = [];
  for (let v = 0; v <= scale.max + 1e-9; v += scale.step) values.push(v);
  return values;
}
