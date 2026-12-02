import { useCallback, useEffect, useRef, useState } from 'react';
import type { MemoryContext, MemoryDirectory, MemoryRecord, MemorySummary } from '@pantheon/domain';
import type { BridgeResult } from '@pantheon/protocol';
import { useBoard } from './board';
import { runCommand } from './commands';
import { useMemoryQuery } from './memory';
import { failureText } from '../lib/daemon-text';
import { sendProjectCommand, type MutationResult } from './project-read';
import { STREAM_KINDS } from './sync';
import { readQuery, useFocusTick, useRefetchTick } from './workbench-sessions';

export type { MemoryContext, MemoryDirectory };

export interface MemoryRecentItem {
  at: number;
  kind: 'proposed' | 'committed' | 'archived' | 'restored' | 'retraction_undone';
  memory_id: string;
  memory_kind: MemoryRecord['kind'];
  reason?: NonNullable<MemoryRecord['reason']>;
  key: string;
  title: string;
  actor: string;
}

export interface ContextError {
  code: string;
  message: string;
}

export interface BudgetRefusal {
  used_bytes?: number;
  limit_bytes?: number;
  largest_records: { id: string; title: string; bytes: number }[];
}

export const budgetRefusal = (error: { code: string }): BudgetRefusal => ({
  largest_records: [],
  ...(error as { details?: Partial<BudgetRefusal> }).details,
});

export interface Waiting {
  count: number;
  oldest: number | null;
}

async function readContext(project_id: string): Promise<BridgeResult<MemoryContext>> {
  const result = await runCommand('memory.context', { project_id }, null, { refresh: false });
  return result as BridgeResult<MemoryContext>;
}

export function useMemoryContext(projectId: string) {
  const sequence = useBoard(
    (s) =>
      s.events.findLast((e) => e.project_id === projectId && !STREAM_KINDS.has(e.kind))?.sequence ??
      0,
  );
  const live = useBoard((s) => s.status.state === 'live');
  const reconnects = useRef({ live, count: 0 });
  if (reconnects.current.live !== live)
    reconnects.current = { live, count: reconnects.current.count + (live ? 1 : 0) };
  const tick = useRefetchTick(sequence, false) + useFocusTick() + reconnects.current.count;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    projectId: string | null;
    data: MemoryContext | null;
    error: ContextError | null;
  }>({ projectId: null, data: null, error: null });
  useEffect(() => {
    let current = true;
    void readContext(projectId).then((result) => {
      if (!current) return;
      setState(
        result.ok
          ? { projectId, data: result.value, error: null }
          : {
              projectId,
              data: null,
              error: { code: result.error.code, message: result.error.message },
            },
      );
    });
    return () => {
      current = false;
    };
  }, [projectId, tick, attempt]);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  const mine = state.projectId === projectId;
  return {
    data: mine ? state.data : null,
    error: mine ? state.error : null,
    loading: !mine,
    reload,
  };
}

export const useMemoryRecent = (projectId: string, limit = 5) =>
  useMemoryQuery<{ items: MemoryRecentItem[] }>('memory.recent', projectId, { limit });

export function useMemoryDrafts(projectId: string) {
  const first = useMemoryQuery<MemoryDirectory>('memory.read', projectId, {
    state: 'draft',
    limit: 50,
  });
  const head = first.data;
  const [rest, setRest] = useState<{
    head: MemoryDirectory;
    records: MemorySummary[];
    error: string | null;
  } | null>(null);
  useEffect(() => {
    let cursor = head?.next_cursor;
    if (!head || !cursor) return;
    let live = true;
    void (async () => {
      const records: MemorySummary[] = [];
      while (cursor) {
        const result = await readQuery('memory.read', {
          project_id: projectId,
          state: 'draft',
          limit: '50',
          cursor,
        });
        if (!live) return;
        if (!result.ok) {
          setRest({ head, records: [], error: failureText(result.error) });
          return;
        }
        const page = result.value as MemoryDirectory;
        records.push(...page.records);
        cursor = page.next_cursor;
      }
      setRest({ head, records, error: null });
    })();
    return () => {
      live = false;
    };
  }, [projectId, head]);
  if (!head?.next_cursor) return first;
  const more = rest?.head === head ? rest : null;
  if (more?.error) return { ...first, data: null, error: more.error };
  return {
    ...first,
    data: more ? { ...head, records: [...head.records, ...more.records] } : head,
    loading: first.loading || !more,
  };
}

export function contextCounts(context: MemoryContext) {
  const of = (kind: string) => context.items.filter((i) => i.kind === kind).length;
  return {
    decision: of('decision'),
    report: of('report'),
    note: of('note'),
    omitted: context.omitted,
  };
}

export const maintainMemory = (project_id: string): Promise<MutationResult> =>
  sendProjectCommand('memory.maintain', { project_id }, null);
