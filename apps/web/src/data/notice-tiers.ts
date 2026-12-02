import type { NeedsYouItem } from '@pantheon/domain';
import type { BoardSnapshot, WorkbenchSession } from '@pantheon/protocol';
import type { NeedsNoticeOptions, ResultNoticeOptions } from '../components/Toast';
import { t } from '../i18n';
import { sessionRow } from '../screens/sessions/model';
import type { SessionGroupKey } from '../screens/sessions/session-groups';
import { useShell } from '../store';
import { useCurrentProject } from './current-project';
import { failureText, reasonText } from '../lib/daemon-text';
import type { NoticeCursor, NoticeEvent } from './notifications';
import type { DaemonEvent, SyncView } from './sync';
import { sessionTitle } from './transcript';

export interface NoticeWatch {
  sessionId: string | null;
  queue: string | null;
  focused: boolean;
  elsewhere?: ReadonlySet<string>;
}

export const WATCH_CHANNEL = 'pantheon.watching';

export interface WatchWord {
  window: string;
  session_id: string | null;
}

export type Decision = 'approve' | 'reject';

interface NeedsCard {
  event: NoticeEvent;
  session_id: string | null;
  options: NeedsNoticeOptions & { id: string };
}

type ResultGroup = 'done' | 'review' | 'merged';

export interface ResultCard {
  group: ResultGroup | null;
  event: NoticeEvent;
  project_id: string;
  session_id: string;
  options: ResultNoticeOptions;
  passed?: boolean;
}

const watching = (view: NoticeWatch, sessionId: string | null | undefined) =>
  sessionId !== null &&
  sessionId !== undefined &&
  ((view.focused && view.sessionId === sessionId) || !!view.elsewhere?.has(sessionId));

export const waitInView = (
  view: NoticeWatch,
  wait: {
    id: string;
    project: string;
    session: string | null | undefined;
    approval: boolean;
  },
) => watching(view, wait.session) || (wait.approval && view.focused && view.queue === wait.project);

const opener = (projectId: string, sessionId: string) => () =>
  useShell.getState().openProjectSession(projectId, sessionId);

function heading(board: BoardSnapshot, projectId: string, sessionId: string | undefined): string {
  const session = board.sessions.find((s) => s.id === sessionId);
  return session
    ? sessionTitle(session, board)
    : (board.projects.find((p) => p.id === projectId)?.name ?? '');
}

export function needsKey(item: NeedsYouItem): string | null {
  if (item.kind === 'permission' && item.reason === 'permission_requested') return item.source.id;
  return null;
}

export const needsSession = (item: NeedsYouItem): string | undefined =>
  item.session_id ?? (item.source.table === 'sessions' ? item.source.id : undefined);

export function needsCard(
  item: NeedsYouItem,
  board: BoardSnapshot,
  view: NoticeWatch,
  respond: (item: NeedsYouItem, decision: Decision, heading: string) => void,
): NeedsCard | null {
  const id = needsKey(item);
  if (!id) return null;
  const session_id = item.session_id ?? null;
  const wait = {
    id,
    project: item.project_id,
    session: session_id,
    approval: item.kind === 'permission',
  };
  if (waitInView(view, wait)) return null;
  const name = heading(board, item.project_id, needsSession(item));
  const base = {
    id,
    heading: name,
    since: item.created_at,
    ...(item.session_id ? { open: opener(item.project_id, item.session_id) } : {}),
  };
  const question = item.questions?.[0]?.question;
  if (question !== undefined)
    return {
      event: 'question_asked',
      session_id,
      options: {
        ...base,
        event: t({ id: 'data.noticeTiers.asks', defaultMessage: 'asks you' }),
        summary: question,
      },
    };
  const command = item.binding?.input_summary ?? item.binding?.action;
  const allowed = item.actions.find((a) => a.command === 'approval.respond')?.allowed === true;
  return {
    event: 'approval_requested',
    session_id,
    options: {
      ...base,
      event: t({ id: 'data.noticeTiers.waitsApproval', defaultMessage: 'waiting for approval' }),
      ...(command ? { command } : {}),
      ...(allowed
        ? {
            actions: [
              ...(item.binding?.action === 'AskUserQuestion'
                ? []
                : [
                    {
                      label: t({ id: 'data.noticeTiers.allowOnce', defaultMessage: 'Allow once' }),
                      run: () => respond(item, 'approve', name),
                      primary: true,
                    },
                  ]),
              {
                label: t({ id: 'data.noticeTiers.reject', defaultMessage: 'Reject' }),
                run: () => respond(item, 'reject', name),
              },
            ],
          }
        : {}),
    },
  };
}

const TURN_ENDS: readonly string[] = ['turn.completed', 'turn.failed'];

function failure(projectId: string, sessionId: string, name: string, event: string) {
  return {
    heading: name,
    event,
    tone: 'failed' as const,
    actions: [
      {
        label: t({ id: 'data.noticeTiers.seeFailure', defaultMessage: 'See failures' }),
        run: opener(projectId, sessionId),
      },
    ],
  };
}

export function eventCard(
  event: DaemonEvent,
  board: BoardSnapshot,
  view: NoticeWatch,
): ResultCard | null | undefined {
  const turn = TURN_ENDS.includes(event.kind);
  const sessionId = turn
    ? board.session_turns.find((t) => t.id === event.aggregate_id)?.session_id
    : event.aggregate_id;
  if (!sessionId) return turn ? undefined : null;
  const session = board.sessions.find((s) => s.id === sessionId);
  if (
    session?.change_story ||
    watching(view, sessionId) ||
    !board.projects.some((p) => p.id === event.project_id) ||
    (session?.spawned_by &&
      (event.kind === 'turn.completed' || event.kind === 'session.gate_checked'))
  )
    return null;
  const name = heading(board, event.project_id, sessionId);
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  const result = (group: ResultGroup, kind: NoticeEvent, text: string): ResultCard => ({
    group,
    event: kind,
    project_id: event.project_id,
    session_id: sessionId,
    options: {
      heading: name,
      event: text,
      tone: 'done',
      open: opener(event.project_id, sessionId),
    },
  });
  switch (event.kind) {
    case 'turn.completed':
      return result(
        'done',
        'turn_completed',
        t({ id: 'data.noticeTiers.turnDone', defaultMessage: 'turn finished' }),
      );
    case 'session.merged':
      return result(
        'merged',
        'merged',
        t({ id: 'data.noticeTiers.merged', defaultMessage: 'merged' }),
      );
    case 'turn.failed': {
      const line = typeof payload.error === 'string' ? payload.error.split('\n')[0] : '';
      return {
        group: null,
        event: 'turn_failed',
        project_id: event.project_id,
        session_id: sessionId,
        options: {
          ...failure(
            event.project_id,
            sessionId,
            name,
            t({ id: 'data.noticeTiers.turnFailed', defaultMessage: 'turn failed' }),
          ),
          ...(line ? { summary: line } : {}),
        },
      };
    }
    case 'session.gate_checked': {
      const results = (payload.results ?? []) as {
        name: string;
        exit_code: number;
        timed_out?: boolean;
      }[];
      const failed = results.filter((r) => r.exit_code !== 0 || r.timed_out);
      if (failed.length === 0) return null;
      return {
        group: null,
        event: 'gate_failed',
        project_id: event.project_id,
        session_id: sessionId,
        options: {
          ...failure(
            event.project_id,
            sessionId,
            name,
            t({ id: 'data.noticeTiers.checksFailed', defaultMessage: 'checks failed' }),
          ),
          command: failed[0]!.name,
          summary: t(
            { id: 'data.noticeTiers.failing', defaultMessage: '{count} failing' },
            { count: failed.length },
          ),
        },
      };
    }
    case 'session.merge_blocked': {
      const reason = typeof payload.reason === 'string' ? payload.reason : '';
      return {
        group: null,
        event: 'merge_blocked',
        project_id: event.project_id,
        session_id: sessionId,
        options: {
          ...failure(
            event.project_id,
            sessionId,
            name,
            t({ id: 'data.noticeTiers.mergeBlocked', defaultMessage: 'merge blocked' }),
          ),
          ...(reason ? { summary: reasonText(reason) } : {}),
        },
      };
    }
    default:
      return null;
  }
}

export function liveCards(
  cursor: NoticeCursor | null,
  sync: Pick<SyncView, 'board' | 'events' | 'resync'>,
  view: NoticeWatch,
): { cursor: NoticeCursor; cards: ResultCard[] } {
  const live = cursor !== null && cursor.resync === sync.resync;
  const cards: ResultCard[] = [];
  const seen = new Set<string>();
  for (const event of sync.events) {
    if (seen.has(event.event_id)) continue;
    seen.add(event.event_id);
    if (!live || cursor.seen.has(event.event_id)) continue;
    const card = sync.board ? eventCard(event, sync.board, view) : undefined;
    if (card === undefined) seen.delete(event.event_id);
    else if (card) cards.push(card);
  }
  return { cursor: { resync: sync.resync, seen }, cards };
}

export function becameReady(
  before: readonly WorkbenchSession[] | null,
  after: readonly WorkbenchSession[],
): WorkbenchSession[] {
  if (!before) return [];
  return after.filter(
    (s) => s.state === 'ready' && before.find((b) => b.id === s.id)?.state !== 'ready',
  );
}

export function reviewCards(
  before: readonly WorkbenchSession[] | null,
  after: readonly WorkbenchSession[],
  projectId: string,
  view: NoticeWatch,
): ResultCard[] {
  return becameReady(before, after)
    .filter((s) => !watching(view, s.id))
    .map((s) => ({
      group: 'review',
      event: 'ready_for_review',
      project_id: projectId,
      session_id: s.id,
      passed: s.gate?.state === 'passed',
      options: {
        heading: sessionRow(s).title,
        event: t({ id: 'data.noticeTiers.review', defaultMessage: 'ready for review' }),
        tone: 'review',
        ...(s.changes
          ? { diff: { additions: s.changes.additions, deletions: s.changes.deletions } }
          : {}),
        open: opener(projectId, s.id),
      },
    }));
}

const TURN_END_HOLD_MS = 1500;

export function turnEndHold() {
  const held = new Map<string, ReturnType<typeof setTimeout>>();
  const ready = new Map<string, number>();
  return {
    ended(sessionId: string, show: () => void) {
      if (Date.now() - (ready.get(sessionId) ?? -Infinity) < TURN_END_HOLD_MS) return;
      clearTimeout(held.get(sessionId));
      held.set(
        sessionId,
        setTimeout(() => {
          held.delete(sessionId);
          show();
        }, TURN_END_HOLD_MS),
      );
    },
    ready(sessionId: string) {
      clearTimeout(held.get(sessionId));
      held.delete(sessionId);
      const now = Date.now();
      for (const [id, at] of ready) if (now - at >= TURN_END_HOLD_MS) ready.delete(id);
      ready.set(sessionId, now);
    },
    stop() {
      held.forEach(clearTimeout);
      held.clear();
    },
  };
}

export function stoppedWaiting(
  before: readonly WorkbenchSession[] | null,
  after: readonly WorkbenchSession[],
): string[] {
  if (!before) return [];
  const waited = new Set(before.filter((s) => s.state === 'waiting').map((s) => s.id));
  return after.filter((s) => waited.has(s.id) && s.state !== 'waiting').map((s) => s.id);
}

const LIST_GROUP: Record<ResultGroup, SessionGroupKey> = {
  done: 'review',
  review: 'review',
  merged: 'merged',
};

export function groupCard(
  group: ResultGroup,
  projectId: string,
  count: number,
  passed: boolean,
): ResultNoticeOptions & { id: string } {
  const headings: Record<ResultGroup, string> = {
    review: t(
      {
        id: 'data.noticeTiers.groupReview',
        defaultMessage:
          '{count, plural, one {# session ready for review} other {# sessions ready for review}}',
      },
      { count },
    ),
    done: t(
      {
        id: 'data.noticeTiers.groupDone',
        defaultMessage:
          '{count, plural, one {# session finished a turn} other {# sessions finished a turn}}',
      },
      { count },
    ),
    merged: t(
      {
        id: 'data.noticeTiers.groupMerged',
        defaultMessage: '{count, plural, one {# session merged} other {# sessions merged}}',
      },
      { count },
    ),
  };
  return {
    id: `notice-group-${group}-${projectId}`,
    heading: headings[group],
    tone: group === 'review' ? 'review' : 'done',
    ...(group === 'review' && passed
      ? { summary: t({ id: 'data.noticeTiers.allPassed', defaultMessage: 'All checks passed' }) }
      : {}),
    open: () => {
      useCurrentProject.getState().choose(projectId);
      useShell.getState().openSessionGroup(LIST_GROUP[group]);
    },
  };
}

export function answerFailed(
  name: string,
  error: { code: string; message: string },
): ResultNoticeOptions {
  return {
    heading: name,
    event: t({ id: 'data.noticeTiers.answerFailed', defaultMessage: 'answer not sent' }),
    tone: 'failed',
    summary: failureText(error),
  };
}
