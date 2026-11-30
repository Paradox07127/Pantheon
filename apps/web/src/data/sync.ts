import type {
  BoardSnapshot,
  BridgeResult,
  BrowserRequest,
  DesktopBridge,
  EventFrame,
} from '@pantheon/protocol';

export type DaemonEvent = Extract<EventFrame, { type: 'event' }>['event'];
export type SyncStatus =
  | { state: 'connecting' }
  | { state: 'live' }
  | { state: 'offline'; reason: string; protocol_mismatch?: true };
export interface SyncView {
  board: BoardSnapshot | null;
  events: DaemonEvent[];
  cursor: number;
  changed: number;
  reads: Record<string, { changed: number; cursor: number }>;
  status: SyncStatus;
  error: string | null;
  resync: number;
  trace_revision: number;
  stale: boolean;
}
export const MAX_EVENTS = 2000;
export const REFRESH_DELAY_MS = 100;
const FIRST_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 10_000;
const LIVENESS_MS = 45_000;
export const STREAM_KINDS: ReadonlySet<string> = new Set([
  'agent.message.delta',
  'agent.native',
  'agent.task.progress',
]);
export const STREAM_REFRESH_MS = 2000;
const HIDDEN_FRAME_MS = 250;
export const SLOW_CODES: ReadonlySet<string> = new Set(['query_timeout', 'daemon_busy']);
export const SLOW_RETRY_MS = 2000;
export const WHOLE_READ_MS = 30_000;

const MERGE: Record<keyof BoardSnapshot | 'reviews', 'cursor' | 'id' | 'project_id'> = {
  cursor: 'cursor',
  projects: 'id',
  project_briefs: 'project_id',
  sessions: 'project_id',
  session_turns: 'project_id',
  workspaces: 'project_id',
  reviews: 'project_id',
};
type Rows = Record<string, { id: string; project_id?: string }[] | undefined>;

const SNAPSHOT_KEY = 'pantheon.boardSnapshot.v1';
const SNAPSHOT_LIMIT = 2 * 1024 * 1024;
const SNAPSHOT_SAVE_MS = 1000;

function storedBoards(): Record<string, BoardSnapshot> {
  const raw = localStorage.getItem(SNAPSHOT_KEY);
  if (raw === null) return {};
  try {
    const boards: Record<string, BoardSnapshot> = JSON.parse(raw);
    const valid = (b: BoardSnapshot) =>
      !!b && typeof b.cursor === 'number' && Array.isArray(b.projects);
    if (!boards || typeof boards !== 'object' || !Object.values(boards).every(valid))
      throw new Error('Unknown boards');
    return boards;
  } catch {
    localStorage.removeItem(SNAPSHOT_KEY);
    return {};
  }
}

function restoreBoards(): Record<string, BoardSnapshot> {
  try {
    return storedBoards();
  } catch {
    return {};
  }
}

function storeBoard(
  boards: Record<string, BoardSnapshot>,
  scope: string,
  board: BoardSnapshot,
): Record<string, BoardSnapshot> {
  try {
    let next = { ...boards, [scope]: board };
    let text = JSON.stringify(next);
    if (text.length > SNAPSHOT_LIMIT) text = JSON.stringify((next = { [scope]: board }));
    if (text.length <= SNAPSHOT_LIMIT) {
      localStorage.setItem(SNAPSHOT_KEY, text);
      return next;
    }
  } catch {}
  return boards;
}

export function startSync(
  bridge: Pick<DesktopBridge, 'query' | 'subscribe'>,
  options: { project_id?: string; browser?: (request: BrowserRequest) => void },
  onChange: (view: SyncView) => void,
): { refresh(): void; reconnect(): void; stop(): void } {
  const params = options.project_id ? { project_id: options.project_id } : undefined;
  const scope = options.project_id ?? '';
  const seen = new Set<string>();
  let boards = restoreBoards(),
    board: BoardSnapshot | null = boards[scope] ?? null,
    stale = board !== null,
    saveTimer: ReturnType<typeof setTimeout> | undefined,
    events: DaemonEvent[] = [],
    cursor = 0,
    boardCursor = 0,
    changed = 0,
    reads: SyncView['reads'] = {},
    status: SyncStatus = { state: 'connecting' },
    error: string | null = null,
    resync = 0,
    trace_revision = 0,
    stopped = false,
    backoff = FIRST_BACKOFF_MS,
    replayClosed = false,
    subscription = 0,
    generation = 0,
    boardGeneration = -1,
    streamed = -1,
    starting = 0,
    end: (() => void) | undefined,
    retryTimer: ReturnType<typeof setTimeout> | undefined,
    livenessTimer: ReturnType<typeof setTimeout> | undefined,
    refreshTimer: ReturnType<typeof setTimeout> | undefined,
    refreshAt = 0,
    streamTimer: ReturnType<typeof setTimeout> | undefined,
    refreshBackoff = FIRST_BACKOFF_MS,
    refreshing = false,
    refreshAgain = false,
    pending = new Map<string, number>(),
    readWhole = false,
    wholeReadAt = 0,
    eventAt = 0,
    arrived: DaemonEvent[] = [],
    frame: number | undefined,
    frameTimer: ReturnType<typeof setTimeout> | undefined,
    noticeDue = false;

  const notify = (): void => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    clearTimeout(frameTimer);
    frame = frameTimer = undefined;
    if (!noticeDue || stopped) return;
    noticeDue = false;
    if (arrived.length) {
      events = events.concat(arrived);
      const delivered = events.length - arrived.length;
      arrived = [];
      if (events.length > MAX_EVENTS) {
        if (events.length - MAX_EVENTS > delivered) resync++;
        for (const old of events.splice(0, events.length - MAX_EVENTS)) seen.delete(old.event_id);
      }
    }
    onChange({
      board,
      events,
      cursor,
      changed,
      reads,
      status,
      error,
      resync,
      trace_revision,
      stale,
    });
  };
  const applied = (): void => {
    stale = false;
    saveTimer ??= setTimeout(() => {
      saveTimer = undefined;
      if (board) boards = storeBoard(boards, scope, board);
    }, SNAPSHOT_SAVE_MS);
  };
  const emit = (): void => {
    if (noticeDue) return;
    noticeDue = true;
    if (typeof requestAnimationFrame !== 'function') {
      queueMicrotask(notify);
      return;
    }
    frame = requestAnimationFrame(notify);
    frameTimer = setTimeout(notify, HIDDEN_FRAME_MS);
  };
  const offline = (reason: string): void => {
    status = { state: 'offline', reason };
    emit();
  };
  const retry = (next: () => void): void => {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(next, backoff);
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  };
  const readBoard = (asked = params): Promise<BridgeResult<unknown>> =>
    bridge.query('board', asked).catch((reason: unknown) => ({
      ok: false,
      error: {
        code: 'ipc_failed',
        message: reason instanceof Error ? reason.message : String(reason),
      },
    }));

  function connect(): void {
    const issued = generation;
    if (status.state !== 'offline' || !status.protocol_mismatch) {
      status = { state: 'connecting' };
      emit();
    }
    starting++;
    wholeReadAt = Date.now();
    void readBoard().then((result) => {
      starting--;
      if (stopped || issued !== generation) return;
      if (!result.ok) {
        error = result.error.message;
        if (result.error.code === 'protocol_mismatch') {
          status = { state: 'offline', reason: result.error.message, protocol_mismatch: true };
          emit();
          backoff = MAX_BACKOFF_MS;
        } else if (SLOW_CODES.has(result.error.code)) emit();
        else offline(result.error.message);
        retry(connect);
        return;
      }
      const fresh = result.value as BoardSnapshot;
      if (!board || boardGeneration !== issued || fresh.cursor >= board.cursor) board = fresh;
      boardGeneration = issued;
      cursor = streamed === issued ? Math.min(cursor, board.cursor) : board.cursor;
      boardCursor = board.cursor;
      changed = Math.max(changed, boardCursor);
      reads = { '': { changed, cursor: board.cursor } };
      error = null;
      applied();
      emit();
      subscribe();
    });
  }

  const watch = (): void => {
    clearTimeout(livenessTimer);
    livenessTimer = setTimeout(() => {
      subscription++;
      end?.();
      end = undefined;
      offline('No frame from the daemon');
      retry(subscribe);
    }, LIVENESS_MS);
  };

  function subscribe(): void {
    const id = ++subscription;
    streamed = generation;
    end?.();
    const asked = {
      cursor,
      project_id: options.project_id,
      ...(options.browser && { browser: true }),
    };
    watch();
    end = bridge.subscribe(asked, (frame) => {
      if (stopped || id !== subscription) return;
      clearTimeout(livenessTimer);
      if (frame.type !== 'closed' && frame.type !== 'snapshot_required') watch();
      switch (frame.type) {
        case 'subscribed':
          if (!replayClosed) backoff = FIRST_BACKOFF_MS;
          status = { state: 'live' };
          emit();
          return;
        case 'event':
          replayClosed = false;
          backoff = FIRST_BACKOFF_MS;
          receive(frame.event);
          return;
        case 'heartbeat':
          return;
        case 'trace.changed':
          trace_revision = frame.revision;
          emit();
          return;
        case 'browser.request':
          options.browser?.(frame.request);
          return;
        case 'snapshot_required':
          subscription++;
          generation++;
          boardCursor = changed = 0;
          clearTimeout(refreshTimer);
          clearTimeout(streamTimer);
          refreshTimer = streamTimer = undefined;
          refreshAgain = false;
          pending = new Map();
          readWhole = false;
          events = [];
          arrived = [];
          seen.clear();
          resync++;
          connect();
          return;
        case 'closed':
          offline(`${frame.code} ${frame.reason}`);
          if (frame.code === 1013 && !replayClosed) {
            replayClosed = true;
            subscribe();
          } else retry(subscribe);
      }
    });
  }

  function receive(event: DaemonEvent): void {
    if (seen.has(event.event_id) || event.sequence <= cursor) return;
    seen.add(event.event_id);
    const gap = !options.project_id && event.sequence > cursor + 1;
    if (gap) resync++;
    arrived.push(event);
    cursor = event.sequence;
    eventAt = Date.now();
    emit();
    if (gap) readWhole = true;
    pending.set(event.project_id, event.sequence);
    if (STREAM_KINDS.has(event.kind) && !gap) {
      streamTimer ??= setTimeout(() => {
        streamTimer = undefined;
        fetchBoard();
      }, STREAM_REFRESH_MS);
      return;
    }
    boardCursor = event.sequence;
    scheduleRefresh();
  }

  function scheduleRefresh(delay = REFRESH_DELAY_MS): void {
    const at = Date.now() + delay;
    if (refreshTimer !== undefined && refreshAt <= at) return;
    clearTimeout(refreshTimer);
    refreshAt = at;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      fetchBoard();
    }, delay);
  }

  function fetchBoard(): void {
    if (refreshing) {
      refreshAgain = true;
      return;
    }
    const whole =
      readWhole ||
      !!options.project_id ||
      !board ||
      boardGeneration !== generation ||
      pending.has('') ||
      (pending.size > 0 &&
        Date.now() - wholeReadAt >= WHOLE_READ_MS &&
        (globalThis.document?.visibilityState ?? 'visible') === 'visible');
    const asked = pending;
    if (!whole && !asked.size) return;
    pending = new Map();
    readWhole = false;
    refreshing = true;
    const issued = generation;
    const covers = boardCursor;
    const projects = whole ? [] : [...asked.keys()];
    if (whole) wholeReadAt = Date.now();
    void Promise.all(
      whole ? [readBoard()] : projects.map((project_id) => readBoard({ project_id })),
    ).then((results) => {
      refreshing = false;
      if (stopped) return;
      if (issued === generation) {
        const failed = results.find((result) => !result.ok);
        const answered = projects.filter((_, i) => results[i]!.ok);
        const fresh = results.flatMap((result) =>
          result.ok ? [result.value as BoardSnapshot] : [],
        );
        const at = Math.min(...fresh.map((read) => read.cursor));
        if (fresh.length && (!board || boardGeneration !== issued || at >= board.cursor)) {
          if (whole) board = fresh[0]!;
          else {
            const merged: Record<string, unknown> = {};
            for (const [field, key] of Object.entries(MERGE))
              merged[field] =
                key === 'cursor'
                  ? at
                  : answered.reduce(
                      (rows, project, i) => {
                        const read = new Map(
                          ((fresh[i] as unknown as Rows)[field] ?? []).map((row) => [row.id, row]),
                        );
                        return rows
                          .flatMap((row) => {
                            if (row[key] !== project) return read.has(row.id) ? [] : [row];
                            const replaced = read.get(row.id);
                            read.delete(row.id);
                            return replaced ? [replaced] : [];
                          })
                          .concat([...read.values()]);
                      },
                      (board as unknown as Rows)[field] ?? [],
                    );
            board = merged as unknown as BoardSnapshot;
          }
          for (const [project, sequence] of asked)
            if (
              (whole || answered.includes(project)) &&
              sequence > (whole ? at : fresh[answered.indexOf(project)]!.cursor)
            )
              pending.set(project, Math.max(pending.get(project) ?? 0, sequence));
          boardGeneration = issued;
          applied();
          if (!failed) {
            changed = Math.max(changed, Math.min(covers, board.cursor));
            error = null;
            refreshBackoff = FIRST_BACKOFF_MS;
            if (board.cursor < boardCursor) scheduleRefresh();
          }
          const read = { changed, cursor: board.cursor };
          reads = whole
            ? { '': read }
            : { ...reads, ...Object.fromEntries(answered.map((project) => [project, read])) };
          emit();
        }
        if (failed && !failed.ok) {
          readWhole ||= whole;
          for (const [project, sequence] of asked)
            if (!answered.includes(project))
              pending.set(project, Math.max(pending.get(project) ?? 0, sequence));
          error = failed.error.message;
          emit();
          clearTimeout(refreshTimer);
          refreshTimer = undefined;
          scheduleRefresh(refreshBackoff);
          refreshBackoff = Math.min(refreshBackoff * 2, MAX_BACKOFF_MS);
        }
      }
      if (refreshAgain) {
        refreshAgain = false;
        fetchBoard();
      }
    });
  }

  const onStorage = (e: StorageEvent) => {
    if (e.key === SNAPSHOT_KEY) boards = restoreBoards();
  };
  globalThis.addEventListener?.('storage', onStorage);
  const onFocus = () => {
    readWhole = true;
    scheduleRefresh();
  };
  globalThis.addEventListener?.('focus', onFocus);
  const onVisible = () => {
    if (
      globalThis.document?.visibilityState === 'visible' &&
      eventAt > wholeReadAt &&
      Date.now() - wholeReadAt >= WHOLE_READ_MS
    ) {
      readWhole = true;
      scheduleRefresh();
    }
  };
  globalThis.document?.addEventListener?.('visibilitychange', onVisible);
  connect();
  notify();
  return {
    refresh() {
      readWhole = true;
      scheduleRefresh();
    },
    reconnect() {
      if (starting) return;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      backoff = FIRST_BACKOFF_MS;
      connect();
    },
    stop() {
      stopped = true;
      globalThis.removeEventListener?.('storage', onStorage);
      globalThis.removeEventListener?.('focus', onFocus);
      globalThis.document?.removeEventListener?.('visibilitychange', onVisible);
      end?.();
      clearTimeout(retryTimer);
      clearTimeout(livenessTimer);
      clearTimeout(refreshTimer);
      clearTimeout(streamTimer);
      clearTimeout(saveTimer);
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(frameTimer);
    },
  };
}
