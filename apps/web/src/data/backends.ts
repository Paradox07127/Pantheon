import { useEffect, useRef, useState } from 'react';
import type { BackendSummary } from '@pantheon/protocol';
import { useBoard } from './board';
import { readQuery } from './workbench-sessions';

const NONE: readonly BackendSummary[] = [];

async function readBackends(): Promise<BackendSummary[] | null> {
  const result = await readQuery('backend.list', {});
  if (!result.ok) return null;
  const value = result.value as Partial<BackendSummary>[] | null;
  return Array.isArray(value) &&
    value.every(
      (b) => typeof b?.id === 'string' && Array.isArray(b.runtimes) && Array.isArray(b.models),
    )
    ? (value as BackendSummary[])
    : null;
}

interface BackendsRead {
  list: readonly BackendSummary[];
  done: Promise<readonly BackendSummary[]>;
  at: number | null;
}

const MAX_AGE_MS = 60_000;

let shared: BackendsRead | null = null;

function readOnce(): BackendsRead {
  const known = shared;
  if (known && (known.at === null || Date.now() - known.at < MAX_AGE_MS)) return known;
  const read: BackendsRead = {
    list: known?.list ?? NONE,
    at: null,
    done: readBackends().then((list) => {
      read.list = list ?? NONE;
      read.at = Date.now();
      if (!list && shared === read) shared = null;
      return read.list;
    }),
  };
  shared = read;
  return read;
}

export function useBackends(): readonly BackendSummary[] {
  const [settled, setSettled] = useState<readonly BackendSummary[] | null>(null);
  const live = useBoard((s) => s.status.state === 'live');
  const reconnects = useRef({ live, count: 0 });
  if (reconnects.current.live !== live)
    reconnects.current = { live, count: reconnects.current.count + (live ? 1 : 0) };
  const reconnected = reconnects.current.count;

  useEffect(() => {
    let current = true;
    void readOnce().done.then((list) => {
      if (current) setSettled(list);
    });
    return () => {
      current = false;
    };
  }, [reconnected]);

  return settled ?? shared?.list ?? NONE;
}
