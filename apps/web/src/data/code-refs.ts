import type { BridgeResult, GithubItems, SymbolsSearchResult } from '@pantheon/protocol';
import { readQuery } from './workbench-sessions';

export type CodeSymbol = SymbolsSearchResult['symbols'][number];
export type GithubItem = GithubItems['items'][number];

export async function searchSymbols(
  project_id: string,
  session_id: string | null,
  q: string,
): Promise<BridgeResult<CodeSymbol[]>> {
  const result = await readQuery('symbols.search', {
    project_id,
    ...(session_id ? { session_id } : {}),
    q,
  });
  if (!result.ok) return result;
  const symbols = (result.value as Partial<SymbolsSearchResult> | null)?.symbols;
  if (!Array.isArray(symbols))
    return {
      ok: false,
      error: { code: 'bad_response', message: 'symbols.search result has no symbols' },
    };
  return { ok: true, value: symbols };
}

export async function listGithubItems(
  project_id: string,
  kind: 'pr' | 'issue',
  assigned?: 'me',
): Promise<BridgeResult<GithubItem[]>> {
  const result = await readQuery('github.items', {
    project_id,
    kind,
    ...(assigned ? { assigned } : {}),
  });
  if (!result.ok) return result;
  const items = (result.value as Partial<GithubItems> | null)?.items;
  if (!Array.isArray(items))
    return {
      ok: false,
      error: { code: 'bad_response', message: 'github.items result has no items' },
    };
  return { ok: true, value: items };
}
