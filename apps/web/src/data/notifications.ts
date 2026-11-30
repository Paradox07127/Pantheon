import { useEffect, useRef, useState } from 'react';
import {
  ATTENTION_KINDS,
  DEFAULT_ATTENTION_DELIVERY,
  deliveryFor,
  withinHours,
  type AppSettings,
  type AttentionDelivery,
  type AttentionKind,
  type BoardSnapshot,
  type NotificationTarget,
  type WorkbenchSession,
} from '@pantheon/protocol';
import { waitingSessions } from '../components/NeedsYou';
import { pendingPermissions, sessionRow } from '../screens/sessions/model';
import { t, type Message } from '../i18n';
import { listText } from '../lib/list-text';
import { useShell } from '../store';
import { useAppSettings, type AppSettingsPatch } from './app-settings';
import { useBoard } from './board';
import { focusRequest } from './focus-request';
import { readStorage, writeStorage } from './local-storage';
import { becameReady, needsKey, needsSession, turnEndHold } from './notice-tiers';
import { needRowKey, reasonText, type NeedsYouItem } from './needs-you';
import { visibleProjects } from './projects';
import type { DaemonEvent, SyncView } from './sync';
import { storedValue } from './stored-value';
import { sessionTitle } from './transcript';
import { readQuery, useFocusTick, useRefetchTick } from './workbench-sessions';

export interface Notice {
  title: string;
  body: string;
  target: NotificationTarget;
  silent?: boolean;
  request?: string;
}

export type NoticeEvent =
  | 'approval_requested'
  | 'question_asked'
  | 'turn_completed'
  | 'ready_for_review'
  | 'merged'
  | 'turn_failed'
  | 'gate_failed'
  | 'merge_blocked';

export interface NotificationPrefs {
  sound: boolean;
  badge: boolean;
  keep_awake: boolean;
}

export const NOTIFICATIONS_KEY = 'pantheon.notifications.v3';
export const EARLIER_NOTIFICATIONS_KEY = 'pantheon.notifications.v2';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export function readQuietTime(typed: string): string | null {
  const time = typed.trim().replace(/^(\d):/, '0$1:');
  return TIME.test(time) ? time : null;
}

export const DEFAULT_NOTIFICATIONS: NotificationPrefs = {
  sound: true,
  badge: true,
  keep_awake: true,
};

export function readNotificationPrefs(raw: string | null): NotificationPrefs {
  let value: unknown = null;
  try {
    value = JSON.parse(raw ?? 'null');
  } catch {}
  const v = value as { sound?: unknown; badge?: unknown; keep_awake?: unknown } | null;
  const d = DEFAULT_NOTIFICATIONS;
  const flag = (given: unknown, fallback: boolean) =>
    typeof given === 'boolean' ? given : fallback;
  return {
    sound: flag(v?.sound, d.sound),
    badge: flag(v?.badge, d.badge),
    keep_awake: flag(v?.keep_awake, d.keep_awake),
  };
}

const stored = storedValue({
  key: NOTIFICATIONS_KEY,
  read: readNotificationPrefs,
  fallback: DEFAULT_NOTIFICATIONS,
  earlierKey: EARLIER_NOTIFICATIONS_KEY,
});

export const getNotificationPrefs = stored.get;

export function setNotificationPrefs(patch: Partial<NotificationPrefs>) {
  stored.set({ ...stored.get(), ...patch });
}

export function useNotificationPrefs(): NotificationPrefs {
  return stored.useValue();
}

function useStoredPrefs() {
  useEffect(() => stored.followStorage(), []);
}

export type DeliveryRules = Pick<AppSettings, 'attention_delivery' | 'quiet_hours'>;

let rules: DeliveryRules | null = null;

const getDeliveryRules = () => rules;

const noticeNow = (
  item: { decision?: AttentionKind; created_at: number },
  r: DeliveryRules | null = rules,
  now = Date.now(),
): boolean =>
  !r ||
  deliveryFor(r, { decision: item.decision ?? 'other', created_at: item.created_at }, now) ===
    'now';

const sessionNoticeNow = (
  sessionId: string,
  items: readonly NeedsYouItem[] | null,
  r: DeliveryRules | null = rules,
): boolean =>
  noticeNow(
    items?.find((item) => needsSession(item) === sessionId) ?? {
      decision: 'other',
      created_at: Date.now(),
    },
    r,
  );

const defineMessage = (message: Message): Message => message;

export const DECISION_NAME: Record<AttentionKind, Message> = {
  question: defineMessage({ id: 'settings.notifications.question', defaultMessage: 'Question' }),
  permission: defineMessage({
    id: 'settings.notifications.permission',
    defaultMessage: 'Permission request',
  }),
  budget: defineMessage({ id: 'settings.notifications.budget', defaultMessage: 'Budget' }),
  other: defineMessage({ id: 'settings.notifications.other', defaultMessage: 'Other' }),
  merged: defineMessage({ id: 'settings.notifications.merged', defaultMessage: 'Merged' }),
};

export const DELIVERY_NAME: Record<AttentionDelivery, Message> = {
  now: defineMessage({ id: 'settings.notifications.now', defaultMessage: 'Now' }),
  brief: defineMessage({ id: 'settings.notifications.brief', defaultMessage: 'Brief only' }),
  never: defineMessage({ id: 'settings.notifications.never', defaultMessage: 'Never' }),
};

function readEarlier(raw: string) {
  try {
    return JSON.parse(raw) as {
      events?: Partial<Record<NoticeEvent, { system?: unknown } | null>>;
      quiet_hours?: unknown;
      quiet_start?: unknown;
      quiet_end?: unknown;
    } | null;
  } catch {
    return null;
  }
}

function earlierRules(raw: string): AppSettingsPatch {
  const earlier = readEarlier(raw);
  const on = (event: NoticeEvent) => earlier?.events?.[event]?.system !== false;
  const rule = (now: boolean): AttentionDelivery => (now ? 'now' : 'brief');
  const time = (given: unknown, fallback: string) =>
    typeof given === 'string' && TIME.test(given) ? given : fallback;
  return {
    attention_delivery: {
      permission: rule(on('approval_requested')),
      question: rule(on('question_asked')),
      ...(!on('merged') && { merged: 'brief' as const }),
      ...(!on('turn_completed') && !on('ready_for_review') && { other: 'brief' as const }),
    },
    ...(earlier?.quiet_hours === true && {
      quiet_hours: {
        from: time(earlier.quiet_start, '22:00'),
        to: time(earlier.quiet_end, '08:00'),
      },
    }),
  };
}

function useEarlierPrefs(settings: AppSettings | null, save: (patch: AppSettingsPatch) => void) {
  useEffect(() => {
    if (!settings) return;
    const raw = readStorage(EARLIER_NOTIFICATIONS_KEY);
    if (raw === null) return;
    const untouched =
      !settings.quiet_hours &&
      ATTENTION_KINDS.every(
        (kind) => settings.attention_delivery[kind] === DEFAULT_ATTENTION_DELIVERY[kind],
      );
    if (untouched) save(earlierRules(raw));
    setNotificationPrefs({});
    writeStorage(EARLIER_NOTIFICATIONS_KEY, null);
  }, [settings]);
}

const EVENT_KINDS: Record<string, NoticeEvent> = {
  'turn.completed': 'turn_completed',
  'turn.failed': 'turn_failed',
  'session.gate_checked': 'gate_failed',
  'session.merged': 'merged',
  'session.merge_blocked': 'merge_blocked',
};

const SILENT: readonly NoticeEvent[] = ['turn_completed', 'ready_for_review', 'merged'];

const sound = (event: NoticeEvent, p: NotificationPrefs) =>
  p.sound && !SILENT.includes(event) ? {} : { silent: true };

export interface NoticeCursor {
  resync: number;
  seen: ReadonlySet<string>;
}

interface Request {
  tool?: string;
  questions?: readonly { question: string }[];
}

const TURN_ENDS: readonly string[] = ['turn.completed', 'turn.failed'];

const turnEnds = new WeakSet<Notice>();

const reasonDetail = (reason: string, detail: string): string =>
  t(
    { id: 'data.notifications.reasonDetail', defaultMessage: '{reason}: {detail}' },
    { reason, detail },
  );

function requestBody(request: Request | undefined, baseline: boolean): string {
  const reason = reasonText('permission_requested');
  return (
    request?.questions?.[0]?.question ??
    (request?.tool
      ? reasonDetail(reason, request.tool)
      : baseline
        ? t({
            id: 'data.notifications.baselinePending',
            defaultMessage: 'Baseline awaiting confirmation',
          })
        : reason)
  );
}

export function newlyWaiting(
  previous: readonly WorkbenchSession[] | null,
  sessions: readonly WorkbenchSession[],
): WorkbenchSession[] {
  if (!previous) return [];
  const before = new Set(waitingSessions(previous).map((s) => s.id));
  return waitingSessions(sessions).filter((s) => !before.has(s.id));
}

export function waitNotice(
  session: WorkbenchSession,
  events: readonly DaemonEvent[],
): { title: string; body: string } {
  return {
    title: sessionRow(session).title,
    body: requestBody(pendingPermissions(events, session.id).at(-1), session.workspace_id === null),
  };
}

function eventBody(event: DaemonEvent): string | null {
  switch (event.kind) {
    case 'turn.completed':
      return t({ id: 'data.notifications.turnEnded', defaultMessage: 'Turn ended' });
    case 'turn.failed': {
      const { error } = (event.payload ?? {}) as { error?: unknown };
      return typeof error === 'string' && error
        ? t(
            { id: 'data.notifications.turnFailedWith', defaultMessage: 'Turn failed: {error}' },
            { error },
          )
        : t({ id: 'data.notifications.turnFailed', defaultMessage: 'Turn failed' });
    }
    case 'session.gate_checked': {
      const { results } = (event.payload ?? {}) as {
        results?: { name: string; exit_code: number; timed_out?: boolean }[];
      };
      const failed = results?.find((r) => r.exit_code !== 0 || r.timed_out);
      return failed ? reasonDetail(reasonText('gate_failed'), failed.name) : null;
    }
    case 'session.merged': {
      const { files, additions, deletions } = event.payload as Record<string, number>;
      return t(
        {
          id: 'data.notifications.merged',
          defaultMessage:
            'Merged: {files, plural, one {# file} other {# files}} +{additions} −{deletions}',
        },
        { files, additions, deletions },
      );
    }
    case 'session.merge_blocked': {
      const { reason } = (event.payload ?? {}) as { reason?: string };
      return reason
        ? reasonDetail(reasonText('merge_blocked'), reasonText(reason))
        : reasonText('merge_blocked');
    }
    default:
      return null;
  }
}

const turnSession = (event: DaemonEvent, board: BoardSnapshot): string | undefined =>
  board.session_turns.find((t) => t.id === event.aggregate_id)?.session_id;

function messageNotice(
  event: DaemonEvent,
  board: BoardSnapshot,
  p: NotificationPrefs,
): Notice | null {
  const message = (event.payload ?? {}) as {
    text?: string;
    urgency?: string;
    session_id?: string;
    agent_name?: string;
    delivery?: string;
  };
  const project = board.projects.find((p) => p.id === event.project_id);
  if (!project || !message.session_id || message.delivery === 'feed') return null;
  return {
    title: listText(project.name, message.agent_name),
    body: message.text ?? '',
    target: { project_id: project.id, session_id: message.session_id },
    ...(message.urgency === 'high' ? sound('question_asked', p) : { silent: true }),
  };
}

export function eventNotice(
  event: DaemonEvent,
  board: BoardSnapshot,
  p: NotificationPrefs = getNotificationPrefs(),
  items: readonly NeedsYouItem[] | null = null,
  r: DeliveryRules | null = getDeliveryRules(),
): Notice | null {
  if (event.kind === 'agent_message.created') return messageNotice(event, board, p);
  const kind = EVENT_KINDS[event.kind];
  if (!kind) return null;
  const body = eventBody(event);
  if (body === null) return null;
  const sessionId = TURN_ENDS.includes(event.kind) ? turnSession(event, board) : event.aggregate_id;
  const project = board.projects.find((p) => p.id === event.project_id);
  const session = board.sessions.find((s) => s.id === sessionId);
  if (!sessionId || !project || session?.change_story) return null;
  if (session?.spawned_by && (kind === 'turn_completed' || kind === 'gate_failed')) return null;
  if (kind === 'merged' && !noticeNow({ decision: 'merged', created_at: Date.now() }, r))
    return null;
  if (kind !== 'merged' && !sessionNoticeNow(sessionId, items, r)) return null;
  const notice = {
    title: session ? listText(project.name, sessionTitle(session, board)) : project.name,
    body,
    target: { project_id: project.id, session_id: sessionId },
    ...sound(kind, p),
  };
  if (kind === 'turn_completed') turnEnds.add(notice);
  return notice;
}

export function liveNotices(
  cursor: NoticeCursor | null,
  sync: Pick<SyncView, 'board' | 'events' | 'resync'>,
  p: NotificationPrefs = getNotificationPrefs(),
  items: readonly NeedsYouItem[] | null = null,
): { cursor: NoticeCursor; notices: Notice[] } {
  const live = cursor !== null && cursor.resync === sync.resync;
  const notices: Notice[] = [];
  const seen = new Set<string>();
  for (const event of sync.events) {
    if (seen.has(event.event_id)) continue;
    seen.add(event.event_id);
    if (!live || cursor.seen.has(event.event_id)) continue;
    if (!sync.board || (TURN_ENDS.includes(event.kind) && !turnSession(event, sync.board))) {
      seen.delete(event.event_id);
      continue;
    }
    const notice = eventNotice(event, sync.board, p, items);
    if (notice) notices.push(notice);
  }
  return { cursor: { resync: sync.resync, seen }, notices };
}

const INBOX = '';

export const waitsForAnswer = (item: NeedsYouItem) =>
  item.source.table === 'approvals' && item.status === 'pending';

export function badgeCount(
  items: readonly NeedsYouItem[] | null,
  p: NotificationPrefs = getNotificationPrefs(),
): number | null {
  if (!items) return null;
  if (!p.badge) return 0;
  return items.filter(waitsForAnswer).length;
}

function heading(board: BoardSnapshot, projectId: string, sessionId: string): string {
  const session = board.sessions.find((s) => s.id === sessionId);
  return session
    ? sessionTitle(session, board)
    : (board.projects.find((p) => p.id === projectId)?.name ?? '');
}

export function requestNotices(
  seen: ReadonlySet<string> | null,
  items: readonly NeedsYouItem[] | null,
  board: BoardSnapshot | null,
  p: NotificationPrefs = getNotificationPrefs(),
  r: DeliveryRules | null = getDeliveryRules(),
): { seen: ReadonlySet<string> | null; notices: Notice[] } {
  if (!items || !board) return { seen, notices: [] };
  const next = new Set<string>();
  const notices: Notice[] = [];
  for (const item of items) {
    const key = needsKey(item);
    if (!key || next.has(key)) continue;
    next.add(key);
    const sessionId = needsSession(item);
    if (!seen || seen.has(key) || !sessionId) continue;
    const question = item.questions?.[0]?.question;
    const kind = question !== undefined ? 'question_asked' : 'approval_requested';
    if (!noticeNow(item, r)) continue;
    const session = heading(board, item.project_id, sessionId);
    notices.push({
      title:
        question !== undefined
          ? t({ id: 'data.notifications.asks', defaultMessage: '{session} asks you' }, { session })
          : t(
              {
                id: 'data.notifications.waitsApproval',
                defaultMessage: '{session} is waiting for your approval',
              },
              { session },
            ),
      body:
        question ?? item.binding?.input_summary ?? item.binding?.action ?? reasonText(item.reason),
      target: { project_id: item.project_id, session_id: sessionId },
      ...(item.source.table === 'approvals' ? { request: item.source.id } : {}),
      ...sound(kind, p),
    });
  }
  return { seen: next, notices };
}

function reviewNotice(
  became: readonly { project_id: string; session: WorkbenchSession }[],
  board: BoardSnapshot | null,
  p: NotificationPrefs = getNotificationPrefs(),
  items: readonly NeedsYouItem[] | null = null,
  r: DeliveryRules | null = getDeliveryRules(),
): Notice | null {
  const ready = became.filter(({ session }) => sessionNoticeNow(session.id, items, r));
  if (ready.length === 0) return null;
  const one = ready.length === 1 ? ready[0]!.session : undefined;
  const projects = [...new Set(ready.map((r) => r.project_id))];
  return {
    title: one
      ? t(
          { id: 'data.notifications.review', defaultMessage: '{session} is ready for review' },
          { session: sessionRow(one).title },
        )
      : t(
          {
            id: 'data.notifications.groupReview',
            defaultMessage:
              '{count, plural, one {# session ready for review} other {# sessions ready for review}}',
          },
          { count: ready.length },
        ),
    body: ready.every((r) => r.session.gate?.state === 'passed')
      ? t({ id: 'data.notifications.allPassed', defaultMessage: 'All checks passed' })
      : listText(
          ...projects.map((id) => board?.projects.find((project) => project.id === id)?.name),
        ),
    target: { project_id: ready[0]!.project_id, session_id: one ? one.id : INBOX },
    ...sound('ready_for_review', p),
  };
}

const SESSION_REASONS: readonly string[] = ['session_turn_stalled'];

export function decisionNotices(
  seen: ReadonlySet<string> | null,
  items: readonly NeedsYouItem[] | null,
  board: BoardSnapshot | null,
  p: NotificationPrefs = getNotificationPrefs(),
  r: DeliveryRules | null = getDeliveryRules(),
): { seen: ReadonlySet<string> | null; notices: Notice[] } {
  if (!items || !board) return { seen, notices: [] };
  const decisions = items.filter((item) => SESSION_REASONS.includes(item.reason));
  const next = new Set<string>();
  const notices: Notice[] = [];
  for (const item of decisions) {
    const key = needRowKey(item);
    if (next.has(key)) continue;
    next.add(key);
    const project = board.projects.find((p) => p.id === item.project_id);
    if (!seen || seen.has(key) || !project || !noticeNow(item, r)) continue;
    notices.push({
      title: project.name,
      body: reasonText(item.reason),
      target: { project_id: project.id, session_id: item.source.id },
      ...sound('approval_requested', p),
    });
  }
  return { seen: next, notices };
}

export function openNotice(target: NotificationTarget, request?: string): void {
  if (target.session_id === INBOX) useShell.getState().openProjectSessions(target.project_id);
  else useShell.getState().openProjectSession(target.project_id, target.session_id);
  if (request) focusRequest(request);
}

export function inQuietHours(r: DeliveryRules | null = getDeliveryRules()): boolean {
  return !!r?.quiet_hours && withinHours(r.quiet_hours, Date.now());
}

export function withFocus(then: (front: boolean) => void): void {
  const bridge = window.pantheon;
  if (!bridge?.appFocused) return then(document.hasFocus());
  void bridge
    .appFocused()
    .catch(() => document.hasFocus())
    .then(then);
}

const asks = new Map<string, { target: NotificationTarget; ask: string }>();
const ASKS_KEPT = 100;

function send(notice: Notice) {
  if (!inQuietHours()) notify(notice);
}

function notify(notice: Notice) {
  withFocus((front) => {
    if (front) return;
    const { request: ask, ...shown } = notice;
    if (ask) {
      const token = crypto.randomUUID();
      asks.set(token, { target: shown.target, ask });
      if (asks.size > ASKS_KEPT) asks.delete(asks.keys().next().value!);
      shown.target = {
        project_id: `${shown.target.project_id}\n${token}`,
        session_id: shown.target.session_id,
      };
    }
    void window.pantheon?.notify(shown).catch(() => {});
  });
}

export const sendTestNotice = (): Promise<boolean> =>
  window.pantheon
    ? window.pantheon
        .notify({
          title: 'Pantheon',
          body: t({ id: 'data.notifications.test', defaultMessage: 'Notifications are on' }),
        })
        .then(
          () => true,
          () => false,
        )
    : Promise.resolve(false);

function useSessionNotices(
  projectId: string | null,
  sessions: readonly WorkbenchSession[] | null,
  hold: ReturnType<typeof turnEndHold>,
) {
  const seen = useRef<{ projectId: string | null; sessions: readonly WorkbenchSession[] } | null>(
    null,
  );
  useEffect(() => {
    if (!sessions || !projectId) return;
    const previous = seen.current?.projectId === projectId ? seen.current.sessions : null;
    seen.current = { projectId, sessions };
    const { board, events } = useBoard.getState();
    const name = board?.projects.find((p) => p.id === projectId)?.name;
    const p = getNotificationPrefs();
    for (const session of newlyWaiting(previous, sessions)) {
      if (session.workspace_id !== null || pendingPermissions(events, session.id).length) continue;
      if (!noticeNow({ decision: 'permission', created_at: Date.now() })) continue;
      const notice = waitNotice(session, events);
      send({
        title: name ? listText(name, notice.title) : notice.title,
        body: notice.body,
        target: { project_id: projectId, session_id: session.id },
        ...sound('approval_requested', p),
      });
      hold.ready(session.id);
    }
    for (const session of becameReady(previous, sessions)) hold.ready(session.id);
  }, [projectId, sessions]);
}

const SESSION_KINDS = ['session.', 'turn.', 'workspace.'];
const newestSessionEvent = (events: readonly DaemonEvent[]): number => {
  for (let i = events.length - 1; i >= 0; i--)
    if (SESSION_KINDS.some((prefix) => events[i]!.kind.startsWith(prefix)))
      return events[i]!.sequence;
  return 0;
};

type SessionLists = Readonly<Record<string, readonly WorkbenchSession[]>>;
const NO_LISTS: SessionLists = {};

function useEverySessionList(): SessionLists {
  const projects = useBoard((s) => s.board?.projects);
  const ids = visibleProjects(projects ?? []).map((p) => p.id);
  const key = ids.join('\n');
  const resync = useBoard((s) => s.resync);
  const tick = useRefetchTick(
    useBoard((s) => newestSessionEvent(s.events)),
    false,
  );
  const focus = useFocusTick();
  const live = useBoard((s) => s.status.state === 'live');
  const reconnects = useRef({ live, count: 0 });
  if (reconnects.current.live !== live)
    reconnects.current = { live, count: reconnects.current.count + (live ? 1 : 0) };
  const reconnected = reconnects.current.count;
  const [lists, setLists] = useState(NO_LISTS);
  const sent = useRef({
    triggers: null as readonly unknown[] | null,
    through: 0,
    order: 0,
    whole: 0,
    by: {} as Record<string, number>,
  });
  useEffect(() => {
    if (!ids.length) return;
    const s = sent.current;
    const triggers = [key, focus, resync, reconnected];
    const whole = !s.triggers || triggers.some((each, i) => each !== s.triggers![i]);
    s.triggers = triggers;
    const { events } = useBoard.getState();
    const touched = new Set(
      events
        .filter(
          (e) =>
            e.sequence > s.through && SESSION_KINDS.some((prefix) => e.kind.startsWith(prefix)),
        )
        .map((e) => e.project_id),
    );
    s.through = newestSessionEvent(events);
    const read = whole || touched.has('') ? ids : ids.filter((id) => touched.has(id));
    if (!read.length) return;
    const order = ++s.order;
    if (whole) s.whole = order;
    for (const id of read) s.by[id] = order;
    void Promise.all(read.map((project_id) => readQuery('session.list', { project_id }))).then(
      (results) => {
        if (order < s.whole) return;
        setLists((all) => {
          const next: Record<string, readonly WorkbenchSession[]> = whole
            ? Object.fromEntries(Object.entries(all).filter(([id]) => read.includes(id)))
            : { ...all };
          results.forEach((result, i) => {
            const id = read[i]!;
            if (s.by[id] !== order) return;
            if (result.ok && Array.isArray(result.value))
              next[id] = result.value as WorkbenchSession[];
            else delete next[id];
          });
          return next;
        });
      },
    );
  }, [key, tick, focus, resync, reconnected]);
  return lists;
}

function useReviewNotices(
  lists: SessionLists,
  hold: ReturnType<typeof turnEndHold>,
  items: { current: readonly NeedsYouItem[] | null },
) {
  const before = useRef(NO_LISTS);
  useEffect(() => {
    const ready = Object.entries(lists).flatMap(([project_id, list]) =>
      becameReady(before.current[project_id] ?? null, list).map((session) => ({
        project_id,
        session,
      })),
    );
    before.current = { ...before.current, ...lists };
    for (const { session } of ready) hold.ready(session.id);
    const review = reviewNotice(ready, useBoard.getState().board, undefined, items.current);
    if (review) send(review);
  }, [lists]);
}

function useRequestNotices(items: readonly NeedsYouItem[] | null) {
  const seen = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    const next = requestNotices(seen.current, items, useBoard.getState().board);
    seen.current = next.seen;
    next.notices.forEach(notify);
  }, [items]);
}

function useDecisionNotices(items: readonly NeedsYouItem[] | null) {
  const seen = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    const next = decisionNotices(seen.current, items, useBoard.getState().board);
    seen.current = next.seen;
    next.notices.forEach(notify);
  }, [items]);
}

function useKeepAwake(enabled: boolean) {
  const running = useBoard(
    (s) => s.board?.sessions.filter((session) => session.state === 'running').length ?? 0,
  );
  useEffect(() => {
    void window.pantheon?.keepAwake?.({ enabled, running }).catch(() => {});
  }, [enabled, running]);
}

export function useNotices(
  projectId: string | null,
  sessions: readonly WorkbenchSession[] | null,
  items: readonly NeedsYouItem[] | null = null,
) {
  const p = useNotificationPrefs();
  useStoredPrefs();
  const { settings, save } = useAppSettings();
  useEffect(() => {
    rules = settings;
  }, [settings]);
  useEarlierPrefs(settings, (patch) => void save(patch));
  const hold = useRef(turnEndHold());
  useEffect(() => () => hold.current.stop(), []);
  const latest = useRef(items);
  latest.current = items;
  useSessionNotices(projectId, sessions, hold.current);
  useReviewNotices(useEverySessionList(), hold.current, latest);
  useRequestNotices(items);
  useDecisionNotices(items);
  useKeepAwake(p.keep_awake);
  const board = useBoard((s) => s.board);
  const events = useBoard((s) => s.events);
  const resync = useBoard((s) => s.resync);
  const cursor = useRef<NoticeCursor | null>(null);
  useEffect(() => {
    const next = liveNotices(cursor.current, { board, events, resync }, undefined, latest.current);
    cursor.current = next.cursor;
    for (const notice of next.notices)
      if (turnEnds.has(notice)) hold.current.ended(notice.target.session_id, () => send(notice));
      else send(notice);
  }, [board, events, resync]);
  useEffect(
    () =>
      window.pantheon?.onNotificationClick((target) => {
        const [project_id = '', token] = target.project_id.split('\n');
        const sent = token === undefined ? undefined : asks.get(token);
        const ask = sent?.ask;
        const waiting = latest.current?.some(
          (item) =>
            item.source.table === 'approvals' &&
            item.source.id === ask &&
            item.status === 'pending',
        );
        openNotice(
          sent?.target ?? { project_id, session_id: target.session_id },
          waiting ? ask : undefined,
        );
      }),
    [],
  );
}
