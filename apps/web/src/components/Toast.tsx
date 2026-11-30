import { Toast } from '@base-ui/react/toast';
import { Check, CircleDot, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { useNow } from '../data/needs-you';
import { t } from '../i18n';
import { useShell } from '../store';
import { Clip } from './Clip';
import { DiffCounts } from './DiffCounts';
import './toast.css';
import './notice-card.css';

export const toastManager = Toast.createToastManager();

type ToastKind = 'result' | 'failure' | 'needs';

const TIMEOUTS: Record<ToastKind, number> = { result: 5000, failure: 10_000, needs: 0 };

interface ToastOptions {
  title: string;
  action?: { label: string; run: () => void };
  kind?: ToastKind;
  onClose?: () => void;
}

interface NoticeAction {
  label: string;
  run: () => void;
  primary?: boolean;
}

interface NoticeCardOptions {
  id?: string;
  heading: string;
  event?: string;
  command?: string;
  summary?: string;
  actions?: NoticeAction[];
  open?: () => void;
}

export interface NeedsNoticeOptions extends NoticeCardOptions {
  since?: number;
}

export interface ResultNoticeOptions extends NoticeCardOptions {
  tone: 'done' | 'review' | 'failed';
  diff?: { additions: number; deletions: number };
}

type NoticeCard =
  ({ tier: 'needs' } & NeedsNoticeOptions) | ({ tier: 'result' } & ResultNoticeOptions);

type ToastItem = Toast.Root.ToastObject<{ count: number; card?: NoticeCard }>;

let last: { key: string; id: string; count: number } | null = null;

export function toast({ title, action, kind = 'result', onClose }: ToastOptions): string {
  const key = `${kind}:${title}`;
  const count = !action && last?.key === key ? last.count + 1 : 1;
  let ran = false;
  const id: string = toastManager.add({
    ...(count > 1 ? { id: last!.id } : {}),
    title,
    type: kind,
    timeout: TIMEOUTS[kind],
    priority: kind === 'needs' ? 'high' : 'low',
    data: { count },
    onClose: () => {
      if (last?.id === id) last = null;
      onClose?.();
    },
    ...(action
      ? {
          actionProps: {
            children: action.label,
            onClick: () => {
              toastManager.close(id);
              if (ran) return;
              ran = true;
              action.run();
            },
          },
        }
      : {}),
  });
  last = action ? null : { key, id, count };
  return id;
}

export function holdToastAction(id: string, held: boolean): void {
  toastManager.update(id, (shown) => ({ actionProps: { ...shown.actionProps, disabled: held } }));
}

function addCard(card: NoticeCard, kind: ToastKind): string {
  return toastManager.add({
    ...(card.id ? { id: card.id } : {}),
    title: card.heading,
    type: kind,
    timeout: TIMEOUTS[kind],
    priority: kind === 'needs' ? 'high' : 'low',
    data: { count: 1, card },
  });
}

export function noticeNeeds(options: NeedsNoticeOptions): string {
  return addCard({ tier: 'needs', ...options }, 'needs');
}

export function noticeResult(options: ResultNoticeOptions): string {
  return addCard({ tier: 'result', ...options }, options.tone === 'failed' ? 'failure' : 'result');
}

export function closeNotice(id: string): void {
  toastManager.close(id);
}

const MARKS: Record<ToastKind, typeof Check> = { result: Check, failure: X, needs: CircleDot };

function NoticeWaited({ since }: { since: number }) {
  const minutes = Math.floor((useNow(30_000) - since) / 60_000);
  return minutes < 1 ? null : (
    <span className="nc-wait">
      {t(
        { id: 'components.noticeCard.waited', defaultMessage: 'waited {minutes} min' },
        { minutes },
      )}
    </span>
  );
}

const closeButton = () => (
  <Toast.Close
    className="ib toast-x"
    aria-label={t({ id: 'components.toast.close', defaultMessage: 'Dismiss' })}
  >
    <X aria-hidden="true" />
  </Toast.Close>
);

function noticeCard(item: ToastItem, card: NoticeCard, life: ReactNode) {
  const closing = (go: () => void) => () => {
    if (item.transitionStatus === 'ending') return;
    toastManager.close(item.id);
    go();
  };
  const open = card.open && closing(card.open);
  const actions = card.actions ?? [];
  const openButton = card.tier === 'needs' && open;
  return (
    <Toast.Root key={item.id} toast={item} className="toast nc">
      {card.tier === 'result' && open && (
        <button
          type="button"
          className="nc-hit"
          aria-label={t(
            { id: 'components.noticeCard.openTitle', defaultMessage: 'Open {title}' },
            { title: card.heading },
          )}
          onClick={open}
        />
      )}
      <span
        className="nc-mark"
        data-mark={card.tier === 'needs' ? 'wait' : card.tone}
        aria-hidden="true"
      />
      <div className="nc-row">
        <Toast.Title className="nc-title">
          <Clip text={card.heading} className="nc-name" />
          {card.event && (
            <>
              {' '}
              <Clip text={card.event} className="nc-event" />
            </>
          )}
        </Toast.Title>
        {card.tier === 'needs' && card.since !== undefined && <NoticeWaited since={card.since} />}
        {closeButton()}
      </div>
      {card.tier === 'needs' ? (
        <>
          {card.command && (
            <code className="nc-cmd">
              <Clip text={card.command} />
            </code>
          )}
          {card.summary && (
            <p className="nc-text">
              <Clip text={card.summary} />
            </p>
          )}
        </>
      ) : (
        <>
          {(card.command || card.summary) && (
            <p className="nc-line">
              {card.command && (
                <code className="nc-code">
                  <Clip text={card.command} />
                </code>
              )}
              {card.summary && <span className="nc-note">{card.summary}</span>}
            </p>
          )}
          {card.diff && (
            <span className="nc-diff">
              <DiffCounts additions={card.diff.additions} deletions={card.diff.deletions} />
            </span>
          )}
        </>
      )}
      {(actions.length > 0 || openButton) && (
        <div className="nc-acts">
          {actions.map((action) => (
            <button
              key={action.label}
              type="button"
              className={action.primary ? 'btn sm pri' : 'btn sm'}
              onClick={closing(action.run)}
            >
              {action.label}
            </button>
          ))}
          {openButton && (
            <button
              type="button"
              className={actions.length > 0 ? 'btn sm ghost nc-open' : 'btn sm'}
              onClick={open}
            >
              {t({ id: 'components.noticeCard.open', defaultMessage: 'Open' })}
            </button>
          )}
        </div>
      )}
      {life}
    </Toast.Root>
  );
}

export function ToastItems({ toasts }: { toasts: ToastItem[] }) {
  const waiting = toasts.filter((item) => item.limited && item.transitionStatus !== 'ending');
  return (
    <>
      {waiting.length > 0 && (
        <button
          type="button"
          className="btn sm toast-more"
          onClick={() => useShell.getState().openSessionGroup('inbox')}
        >
          {t(
            { id: 'overlays.toast.more', defaultMessage: '{count} more' },
            { count: waiting.length },
          )}
        </button>
      )}
      {toasts.map((item) => {
        const life = item.timeout ? (
          <span
            className="toast-life"
            style={{ animationDuration: `${item.timeout}ms` }}
            aria-hidden="true"
          />
        ) : null;
        if (item.data?.card) return noticeCard(item, item.data.card, life);
        const kind = (item.type ?? 'result') as ToastKind;
        const Mark = MARKS[kind];
        const count = item.data?.count ?? 1;
        return (
          <Toast.Root key={item.id} toast={item} className="toast">
            <Toast.Content className="toast-body">
              <Mark className="toast-mark" data-kind={kind} aria-hidden="true" />
              <Toast.Title className="toast-title" />
              {count > 1 && (
                <span className="toast-n">
                  {t(
                    {
                      id: 'overlays.toast.count',
                      defaultMessage: '{count, plural, one {# time} other {# times}}',
                    },
                    { count },
                  )}
                </span>
              )}
              <Toast.Action className={kind === 'needs' ? 'btn sm pri' : 'btn sm'} />
              {closeButton()}
            </Toast.Content>
            {life}
          </Toast.Root>
        );
      })}
    </>
  );
}

function ToastList() {
  return <ToastItems toasts={Toast.useToastManager().toasts as ToastItem[]} />;
}

function reserve(viewport: HTMLDivElement | null) {
  if (!viewport) return;
  const root = document.documentElement.style;
  const observer = new ResizeObserver(() =>
    root.setProperty('--toast-reserve', `${viewport.offsetHeight}px`),
  );
  observer.observe(viewport);
  return () => {
    observer.disconnect();
    root.removeProperty('--toast-reserve');
  };
}

export function Toasts() {
  return (
    <Toast.Provider toastManager={toastManager} limit={3} timeout={TIMEOUTS.result}>
      <Toast.Portal>
        <Toast.Viewport
          ref={reserve}
          className="toast-vp"
          aria-label={t({ id: 'components.toast.region', defaultMessage: 'Notifications' })}
        >
          <ToastList />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}
