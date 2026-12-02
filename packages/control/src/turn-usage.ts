import type { ControlContext } from './context.js';

export function turnInputTokens(
  ctx: ControlContext,
  query: {
    project_id: string;
    since: number;
    since_sequence?: number;
    until?: number;
    session_ids?: string[];
  },
): { input_tokens: number; ended_at: number }[] {
  if (query.session_ids?.length === 0) return [];
  const cursor = query.since_sequence;
  const conditions = ['project_id=?', cursor === undefined ? 'ended_at>?' : 'terminal_sequence>?'];
  const params: (string | number)[] = [query.project_id, cursor ?? query.since];
  if (query.until !== undefined) {
    conditions.push('ended_at<?');
    params.push(query.until);
  }
  if (query.session_ids) {
    conditions.push(`session_id IN (${query.session_ids.map(() => '?').join(',')})`);
    params.push(...query.session_ids);
  }
  return ctx.store
    .statement(
      `
    SELECT coalesce(input_tokens,0) AS input_tokens, ended_at
    FROM project_turn_usage
    WHERE ${conditions.join(' AND ')}
    ORDER BY ${cursor === undefined ? 'ended_at, terminal_sequence' : 'terminal_sequence'}
  `,
    )
    .all(...params) as { input_tokens: number; ended_at: number }[];
}
