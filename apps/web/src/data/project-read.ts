import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectRead } from '@pantheon/domain';
import type { BridgeResult, CommandType } from '@pantheon/protocol';
import { t } from '../i18n';
import { useBoard } from './board';
import { runCommand } from './commands';
import { failureText } from '../lib/daemon-text';
import { cachedQuery, noteResync, readCached, storeQuery } from './query-cache';
import { SLOW_CODES, SLOW_RETRY_MS, type DaemonEvent } from './sync';
import { readQuery } from './workbench-sessions';

export type { ProjectRead };
export type ProjectBrief = NonNullable<ProjectRead['brief']>;

const UNAVAILABLE: readonly string[] = ['unknown_route', 'unsupported_command'];

const isUnavailable = (code: string): boolean => UNAVAILABLE.includes(code);

export interface ProjectReadState {
  read: ProjectRead | null;
  error: string | null;
  unavailable: boolean;
  loading: boolean;
  stale: boolean;
  reload: () => void;
}

export const REPOSITORY_KINDS: ReadonlySet<string> = new Set([
  'workspace.repository_changed',
  'workspace.ready',
  'workspace.registered',
  'workspace.removed',
  'session.merged',
  'session.rolled_back',
  'session.discarded',
  'session.deleted',
  'session.archived',
  'session.unarchived',
  'session.forked',
  'session.adopted',
  'session.write_detected',
  'turn.completed',
]);

function newestOf(
  events: readonly DaemonEvent[],
  project_id: string | null,
  kinds: ReadonlySet<string>,
) {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.project_id === project_id && kinds.has(event.kind)) return event.sequence;
  }
  return 0;
}

function checked<T>(
  result: BridgeResult<unknown>,
  method: string,
  valid: (value: unknown) => boolean,
): BridgeResult<T> {
  if (!result.ok) return result;
  if (!valid(result.value))
    return { ok: false, error: { code: 'bad_response', message: `${method} shape` } };
  return { ok: true, value: result.value as T };
}

export function useProjectQuery<T>(
  method: string,
  project_id: string | null,
  valid: (value: unknown) => boolean,
  extra?: Record<string, string>,
  options?: { events?: boolean; kinds?: ReadonlySet<string> },
): Omit<ProjectReadState, 'read'> & { read: T | null } {
  const of = extra ? JSON.stringify(extra) : '';
  const cacheKey = (id: string) => (of ? `${id} ${of}` : id);
  const identity = project_id ? `${method} ${cacheKey(project_id)}` : null;
  const ready = useBoard((s) => s.board !== null);
  const events = options?.events ?? false;
  const kinds = options?.kinds;
  const changed = useBoard((s) => {
    if (kinds) return newestOf(s.events, project_id, kinds);
    const read = (project_id !== null && s.reads?.[project_id]) || s.reads?.[''];
    return events ? (read?.changed ?? s.changed) : (read?.cursor ?? s.board?.cursor ?? 0);
  });
  const [focused, setFocused] = useState(0);
  const followsFocus = kinds !== undefined;
  useEffect(() => {
    if (!followsFocus) return;
    const focus = () => setFocused((n) => n + 1);
    window.addEventListener('focus', focus);
    return () => window.removeEventListener('focus', focus);
  }, [followsFocus]);
  const live = useBoard((s) => s.status.state === 'live');
  const resync = useBoard((s) => s.resync);
  noteResync(resync);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    identity: string | null;
    read: T | null;
    error: string | null;
    unavailable: boolean;
    loading: boolean;
    stale: boolean;
  }>({
    identity: null,
    read: null,
    error: null,
    unavailable: false,
    loading: true,
    stale: false,
  });
  const check = useRef(valid);
  check.current = valid;
  const wanted = useRef({ method, project_id, of });
  wanted.current = { method, project_id, of };
  const runs = useRef({ started: 0, taken: 0 });
  const reconnects = useRef({ live, count: 0 });
  if (reconnects.current.live !== live)
    reconnects.current = { live, count: reconnects.current.count + (live ? 1 : 0) };
  const reconnected = reconnects.current.count;
  const counted = useRef<{ reconnected: number; attempt: number } | null>(null);
  const slowRetry = useRef<{ of: string | null; timer?: ReturnType<typeof setTimeout> }>({
    of: null,
  });
  useEffect(() => () => clearTimeout(slowRetry.current.timer), []);

  useEffect(() => {
    if (!project_id || !ready) return;
    clearTimeout(slowRetry.current.timer);
    const bridge = window.pantheon;
    const run = ++runs.current.started;
    const valid = check.current;
    const trigger = `${changed} ${focused} ${resync}`;
    const before = counted.current;
    const share = !before || (before.reconnected === reconnected && before.attempt === attempt);
    counted.current = { reconnected, attempt };
    setState((s) => {
      if (s.identity === identity) return s.read === null ? { ...s, loading: true } : s;
      const hit = (cachedQuery(method, cacheKey(project_id))?.data ?? null) as T | null;
      return {
        identity,
        read: hit,
        error: null,
        unavailable: false,
        loading: hit === null,
        stale: hit !== null,
      };
    });
    const reading = bridge
      ? readCached(
          method,
          cacheKey(project_id),
          () => readQuery(method, { project_id, ...extra }),
          share,
          trigger,
        )
      : readQuery(method, { project_id, ...extra });
    void reading.then((answer) => {
      const result = checked<T>(answer, method, valid);
      const now = wanted.current;
      if (
        now.method !== method ||
        now.project_id !== project_id ||
        now.of !== of ||
        run < runs.current.taken
      )
        return;
      runs.current.taken = run;
      if (result.ok) storeQuery(method, cacheKey(project_id), result.value, Date.now(), reading);
      const slow = !result.ok && SLOW_CODES.has(result.error.code);
      const asked = `${method} ${cacheKey(project_id)}`;
      const retry = slow && slowRetry.current.of !== asked;
      slowRetry.current.of = slow ? asked : null;
      if (retry)
        slowRetry.current.timer = setTimeout(() => setAttempt((n) => n + 1), SLOW_RETRY_MS);
      setState((s) => {
        const read = s.identity === identity ? s.read : null;
        if (slow && s.identity === identity && (retry || read !== null))
          return { ...s, error: null, loading: read === null, stale: s.stale || !retry };
        return result.ok
          ? {
              identity,
              read: result.value,
              error: null,
              unavailable: false,
              loading: false,
              stale: false,
            }
          : {
              identity,
              read,
              error: failureText(result.error),
              unavailable: isUnavailable(result.error.code),
              loading: read === null && run !== runs.current.started,
              stale: s.identity === identity && s.stale,
            };
      });
    });
  }, [method, project_id, of, ready, changed, focused, reconnected, resync, attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  if (!project_id)
    return { read: null, error: null, unavailable: false, loading: false, stale: false, reload };
  if (state.identity !== identity) {
    const hit = (cachedQuery(method, cacheKey(project_id))?.data ?? null) as T | null;
    return {
      read: hit,
      error: null,
      unavailable: false,
      loading: hit === null,
      stale: hit !== null,
      reload,
    };
  }
  return {
    read: state.read,
    error: state.error,
    unavailable: state.unavailable,
    loading: state.loading,
    stale: state.stale,
    reload,
  };
}

export interface Receipt {
  command: CommandType;
  id: string | null;
  revision: number | null;
  at: number;
}

export function receiptOf(command: CommandType, value: unknown, at: number): Receipt {
  const object = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  return {
    command,
    id: typeof object.id === 'string' ? object.id : null,
    revision: typeof object.revision === 'number' ? object.revision : null,
    at,
  };
}

export type MutationResult =
  { ok: true; receipt: Receipt; value: unknown } | { ok: false; error: string };

export async function sendProjectCommand(
  type: CommandType,
  input: Record<string, unknown>,
  expected_revision: number | null,
): Promise<MutationResult> {
  const result = await runCommand(type, input, expected_revision);
  if (result.ok)
    return { ok: true, receipt: receiptOf(type, result.value, Date.now()), value: result.value };
  return {
    ok: false,
    error: isUnavailable(result.error.code)
      ? t(
          {
            id: 'data.projectRead.unavailable',
            defaultMessage: "The backend doesn't provide {type} yet",
          },
          { type },
        )
      : failureText(result.error),
  };
}
