import { useCallback, useEffect, useState } from 'react';
import type { BridgeResult, SignalIssues } from '@pantheon/protocol';
import { failureText } from '../lib/daemon-text';
import { useProjectQuery } from './project-read';
import { readQuery } from './workbench-sessions';

export type { SignalIssues };
export type SignalIssue = SignalIssues['issues'][number];

const isSignals = (value: unknown): boolean =>
  Array.isArray((value as Partial<SignalIssues> | null)?.issues);

const SIGNAL_KINDS: ReadonlySet<string> = new Set([
  'signal.opened',
  'signal.escalated',
  'signal.resolved',
  'session.gate_checked',
  'session.merged',
  'session.merge_blocked',
  'workspace.removed',
]);

export function useProjectSignals(projectId: string | null) {
  return useProjectQuery<SignalIssues>('project.signals', projectId, isSignals, undefined, {
    kinds: SIGNAL_KINDS,
  });
}

export async function readAppSignals(): Promise<BridgeResult<SignalIssues>> {
  const result = await readQuery('app.signals', {});
  if (!result.ok) return result;
  if (!isSignals(result.value))
    return { ok: false, error: { code: 'bad_response', message: 'app.signals shape' } };
  return { ok: true, value: result.value as SignalIssues };
}

export function useAppSignals() {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    read: SignalIssues | null;
    error: string | null;
    loading: boolean;
  }>({ read: null, error: null, loading: true });
  useEffect(() => {
    let current = true;
    setState((s) => (s.loading ? s : { ...s, loading: true }));
    void readAppSignals().then((result) => {
      if (!current) return;
      setState((s) =>
        result.ok
          ? { read: result.value, error: null, loading: false }
          : { read: s.read, error: failureText(result.error), loading: false },
      );
    });
    return () => {
      current = false;
    };
  }, [attempt]);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  return { ...state, reload };
}
