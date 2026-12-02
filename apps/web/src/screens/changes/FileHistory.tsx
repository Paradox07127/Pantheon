import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import { ArrowLeft, FileText } from 'lucide-react';
import type { RepoBlame, RepoFileHistory, WorkbenchSession } from '@pantheon/protocol';
import { Clip } from '../../components/Clip';
import { LoadError } from '../../components/LoadError';
import { Skeleton } from '../../components/PanelBoundary';
import { shortSha } from '../../data/format';
import { ageText, useNow } from '../../lib/time-text';
import { useRepoBlame, useRepoFileHistory } from '../../data/repo';
import { t } from '../../i18n';
import { listText } from '../../lib/list-text';
import { sessionRow } from '../sessions/session-groups';
import { CommitAttribution } from './CommitAttribution';
import './file-history.css';

const LINE_PX = 20;
const PIECE_LINES = 100;
const MARGIN_PX = 800;

type Chunk = RepoBlame['chunks'][number];
type Piece = { chunk: Chunk; from: number; to: number; tail: boolean };
type Sizes = { pieces: Map<number, number>; who: number };
type View = { top: number; height: number };

function blamePieces(chunks: readonly Chunk[], lineCount: number) {
  const pieces: Piece[] = [];
  for (const chunk of chunks) {
    const end = Math.min(chunk.start + chunk.count - 1, lineCount);
    for (let from = chunk.start; from <= end; from += PIECE_LINES) {
      const to = Math.min(from + PIECE_LINES - 1, end);
      pieces.push({ chunk, from, to, tail: to === end });
    }
  }
  return pieces;
}

function pieceWindow(pieces: readonly Piece[], sizes: Sizes, view: View) {
  const low = view.top - MARGIN_PX;
  const high = view.top + view.height + MARGIN_PX;
  let y = 0;
  let first = -1;
  let last = -1;
  let before = 0;
  let shown = 0;
  pieces.forEach((piece, i) => {
    const lines = (piece.to - piece.from + 1) * LINE_PX;
    const height =
      sizes.pieces.get(piece.from) ??
      (piece.from === piece.chunk.start ? Math.max(lines, sizes.who) : lines);
    if (y + height > low && y < high) {
      if (first < 0) {
        first = i;
        before = y;
      }
      last = i;
      shown = y + height - before;
    }
    y += height;
  });
  return {
    shown: first < 0 ? [] : pieces.slice(first, last + 1),
    before,
    after: y - before - shown,
  };
}

const sessionName = (id: string, sessions: readonly WorkbenchSession[] | null) => {
  const session = sessions?.find((s) => s.id === id);
  return session ? sessionRow(session).title : id;
};

function pendingLines(blame: RepoBlame, shown: number) {
  const marks = new Map<number, string[]>();
  for (const { session_id, ranges } of blame.pending)
    for (const { start, count } of ranges) {
      const first = Math.max(start, 1);
      const last = Math.min(first + Math.max(count, 1) - 1, shown);
      for (let n = first; n <= last; n++) {
        const at = marks.get(n) ?? [];
        if (!at.includes(session_id)) marks.set(n, [...at, session_id]);
      }
    }
  return marks;
}

function parseBlame(blame: RepoBlame) {
  if (blame.text === undefined) return null;
  const lines = blame.text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return {
    lines,
    marks: pendingLines(blame, lines.length),
    pieces: blamePieces(blame.chunks, lines.length),
  };
}

function blameLines(
  blame: RepoBlame,
  parsed: ReturnType<typeof parseBlame>,
  sizes: Sizes,
  view: View,
  list: RefObject<HTMLDivElement | null>,
  sessions: readonly WorkbenchSession[] | null,
  now: number,
  onOpenCommit: (sha: string) => void,
) {
  if (!parsed)
    return (
      <span className="chg-mu">
        {t({
          id: 'changes.commits.file.binary',
          defaultMessage: 'Binary file, contents not shown',
        })}
      </span>
    );
  const { lines, marks } = parsed;
  const { shown, before, after } = pieceWindow(parsed.pieces, sizes, view);
  return (
    <>
      {blame.truncated && (
        <span className="chg-mu">
          {t(
            {
              id: 'changes.commits.file.partial',
              defaultMessage:
                'Only the first {count, plural, one {# line} other {# lines}} are shown',
            },
            { count: lines.length },
          )}
        </span>
      )}
      <div className="chf-lines" ref={list}>
        <div aria-hidden="true" style={{ height: before }} />
        {shown.map(({ chunk, from, to, tail }) => (
          <div
            key={from}
            className="chf-chunk"
            data-at={from}
            data-head={from === chunk.start || undefined}
            data-tail={tail || undefined}
          >
            {from === chunk.start && (
              <div className="chf-who">
                <button
                  type="button"
                  className="cpr-link mono"
                  title={chunk.sha}
                  onClick={() => onOpenCommit(chunk.sha)}
                >
                  {shortSha(chunk.sha)}
                </button>
                <Clip text={chunk.author} />
                <time className="chg-mu" dateTime={new Date(chunk.at).toISOString()}>
                  {ageText(chunk.at, now)}
                </time>
                <CommitAttribution commit={chunk} sessions={sessions} place="list" />
              </div>
            )}
            <div className="chf-code-col">
              {lines.slice(from - 1, to).map((code, i) => {
                const n = from + i;
                const pending = marks.get(n) ?? [];
                return (
                  <div key={n} className="chf-ln" data-pending={pending.length > 0 || undefined}>
                    <span className="chf-n">{n}</span>
                    <span className="chf-code">{code}</span>
                    {pending.length > 0 && (
                      <span className="chf-marks">
                        {pending.map((id) => {
                          const label = t(
                            {
                              id: 'changes.commits.file.pending',
                              defaultMessage: "{name}'s unmerged change",
                            },
                            { name: sessionName(id, sessions) },
                          );
                          return (
                            <span
                              key={id}
                              className="chf-mark"
                              role="img"
                              aria-label={label}
                              title={label}
                            />
                          );
                        })}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
        <div aria-hidden="true" style={{ height: after }} />
      </div>
    </>
  );
}

function historyParts(
  history: RepoFileHistory,
  sessions: readonly WorkbenchSession[] | null,
  now: number,
  onOpenCommit: (sha: string) => void,
  onOpenFile: (path: string) => void,
) {
  const top = Math.max(1, ...history.weekly.map((w) => w.count));
  const changesName = t({ id: 'changes.commits.file.changes', defaultMessage: 'Commits' });
  const cochangeName = t({
    id: 'changes.commits.file.cochange',
    defaultMessage: 'Often changed with it',
  });
  return (
    <>
      <div
        className="chf-weeks"
        role="img"
        aria-label={t(
          {
            id: 'changes.commits.file.weekly',
            defaultMessage: 'Commits in each of the last {weeks} weeks: {counts}',
          },
          {
            weeks: history.weekly.length,
            counts: listText(...history.weekly.map((w) => String(w.count))),
          },
        )}
      >
        {history.weekly.map((w) => (
          <i key={w.start} style={{ '--v': `${(w.count / top) * 100}%` } as CSSProperties} />
        ))}
      </div>
      <section className="chg-sec" aria-label={changesName}>
        <b>{changesName}</b>
        <ul className="chf-list">
          {history.changes.map((c) => (
            <li key={c.sha}>
              <button type="button" className="chf-row" onClick={() => onOpenCommit(c.sha)}>
                <span className="mono chg-mu">{shortSha(c.sha)}</span>
                <Clip text={c.subject} />
                <time className="chg-mu" dateTime={new Date(c.committed_at).toISOString()}>
                  {ageText(c.committed_at, now)}
                </time>
              </button>
              <CommitAttribution commit={c} sessions={sessions} place="list" />
            </li>
          ))}
        </ul>
      </section>
      {history.cochange.length > 0 && (
        <section className="chg-sec" aria-label={cochangeName}>
          <b>{cochangeName}</b>
          <ul className="chf-list">
            {history.cochange.map((c) => (
              <li key={c.path}>
                <button
                  type="button"
                  className="chf-co"
                  title={c.path}
                  onClick={() => onOpenFile(c.path)}
                >
                  <FileText className="ic-sm chg-mu" aria-hidden="true" />
                  <Clip text={c.path} className="mono" />
                  <span className="chg-mu chg-num">
                    {t(
                      {
                        id: 'changes.commits.file.together',
                        defaultMessage: '{count, plural, one {# time} other {# times}}',
                      },
                      { count: c.together },
                    )}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

export function FileHistory({
  projectId,
  path,
  at,
  sessions,
  onOpenCommit,
  onOpenFile,
  onBack,
}: {
  projectId: string | null;
  path: string;
  at?: string;
  sessions: readonly WorkbenchSession[] | null;
  onOpenCommit: (sha: string) => void;
  onOpenFile: (path: string) => void;
  onBack: () => void;
}) {
  const blame = useRepoBlame(projectId, path, at);
  const history = useRepoFileHistory(projectId, path);
  const now = useNow(60_000);
  const parsed = useMemo(() => blame.read && parseBlame(blame.read), [blame.read]);
  const sizes = useMemo<Sizes>(() => ({ pieces: new Map(), who: 0 }), [blame.read]);
  const scroller = useRef<HTMLDivElement | null>(null);
  const list = useRef<HTMLDivElement | null>(null);
  const [view, setView] = useState<View>({ top: 0, height: 0 });
  const follow = (remeasured = false) => {
    const box = scroller.current;
    const el = list.current;
    if (!box || !el) return;
    const top = box.getBoundingClientRect().top - el.getBoundingClientRect().top;
    const height = box.clientHeight;
    setView((v) => (!remeasured && v.top === top && v.height === height ? v : { top, height }));
  };
  useLayoutEffect(() => {
    let remeasured = false;
    for (const piece of Array.from(list.current?.children ?? []) as HTMLElement[]) {
      if (piece.dataset.at === undefined) continue;
      const at = Number(piece.dataset.at);
      if (sizes.pieces.get(at) !== piece.offsetHeight) {
        sizes.pieces.set(at, piece.offsetHeight);
        remeasured = true;
      }
      const who = piece.dataset.head && (piece.firstElementChild as HTMLElement).offsetHeight;
      if (who && who > sizes.who) {
        sizes.who = who;
        remeasured = true;
      }
    }
    follow(remeasured);
  });
  useEffect(() => {
    const box = scroller.current;
    if (!box) return;
    const observer = new ResizeObserver(() => follow());
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  const blameName = t({ id: 'changes.commits.file.blame', defaultMessage: 'Lines' });
  const historyName = t({ id: 'changes.commits.file.history', defaultMessage: 'History' });
  return (
    <aside
      className="chg-insp"
      data-wide=""
      aria-label={t(
        { id: 'changes.commits.file.label', defaultMessage: 'History of {path}' },
        { path },
      )}
    >
      <div className="chg-insp-h">
        <button
          type="button"
          className="ib"
          aria-label={t({ id: 'changes.commits.file.back', defaultMessage: 'Back to the commit' })}
          onClick={onBack}
        >
          <ArrowLeft aria-hidden="true" />
        </button>
        <h2>
          <Clip text={path} className="mono" />
        </h2>
      </div>
      <div className="chg-insp-b" ref={scroller} onScroll={() => follow()}>
        <section className="chg-sec" aria-label={historyName}>
          {history.error && <LoadError message={history.error} onRetry={history.reload} />}
          {history.read
            ? historyParts(history.read, sessions, now, onOpenCommit, onOpenFile)
            : !history.error && <Skeleton />}
        </section>
        <section className="chg-sec" aria-label={blameName}>
          <b>{blameName}</b>
          {blame.error && <LoadError message={blame.error} onRetry={blame.reload} />}
          {blame.read
            ? blameLines(blame.read, parsed, sizes, view, list, sessions, now, onOpenCommit)
            : !blame.error && <Skeleton />}
        </section>
      </div>
    </aside>
  );
}
