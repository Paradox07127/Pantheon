import type { BridgeResult, SessionSearchResult } from '@pantheon/protocol';
import { readQuery } from './workbench-sessions';

export type { SessionSearchResult };

const LIMIT = '8';

/** GET /v1/session.search over every project, archived sessions included, or over project_id only. */
export async function searchSessions(
  text: string,
  project_id: string | null,
): Promise<BridgeResult<SessionSearchResult>> {
  const result = await readQuery('session.search', {
    text,
    limit: LIMIT,
    ...(project_id !== null ? { project_id } : {}),
  });
  if (!result.ok) return result;
  const value = result.value as Partial<SessionSearchResult> | null;
  if (!value || !Array.isArray(value.hits))
    return {
      ok: false,
      error: { code: 'bad_response', message: 'session.search result has no hits' },
    };
  return { ok: true, value: value as SessionSearchResult };
}
