import { useEffect, useRef, useState } from 'react';
import type { SessionTurn } from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { Menu } from '@base-ui/react/menu';
import { Radio } from '@base-ui/react/radio';
import { RadioGroup } from '@base-ui/react/radio-group';
import { CheckIcon, Copy, Ellipsis, GitFork, SquarePen, Undo2, X } from 'lucide-react';
import { create } from 'zustand';
import { useBoard } from '../../data/board';
import { runCommand } from '../../data/commands';
import type { DraftAttachment, GithubRef, SkillRef } from '../../data/drafts';
import { failureText } from '../../lib/daemon-text';
import { ipcFailed } from '../../data/workbench-sessions';
import { t } from '../../i18n';
import { copyText } from '../../lib/clipboard';
import { useShell } from '../../store';
import { usePrefill } from './parts';
import { useThreadFind } from './ThreadFind';
import './runtime-events.css';

interface TurnScopes {
  scopes: Readonly<Record<string, string>>;
  set: (sessionId: string, turnId: string) => void;
  take: (sessionId: string) => string | undefined;
}

export const useTurnScope = create<TurnScopes>()((set, get) => ({
  scopes: {},
  set: (sessionId, turnId) => set((s) => ({ scopes: { ...s.scopes, [sessionId]: turnId } })),
  take: (sessionId) => {
    const turnId = get().scopes[sessionId];
    if (turnId !== undefined)
      set((s) => {
        const { [sessionId]: _, ...rest } = s.scopes;
        return { scopes: rest };
      });
    return turnId;
  },
}));

const revisionNow = (sessionId: string) =>
  useBoard.getState().board?.sessions.find((s) => s.id === sessionId)?.revision ?? null;

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null);
  const copy = async () => {
    setCopied((await copyText(text)) ? 'ok' : 'failed');
  };
  return (
    <button
      type="button"
      className="ib ss-ab"
      aria-label={
        copied === 'ok'
          ? t({ id: 'sessions.thread.copied', defaultMessage: 'Copied' })
          : copied === 'failed'
            ? t({ id: 'sessions.thread.copyFailed', defaultMessage: "Couldn't copy" })
            : t({ id: 'sessions.thread.copy', defaultMessage: 'Copy' })
      }
      onClick={() => void copy()}
      onPointerLeave={() => setCopied(null)}
      onBlur={() => setCopied(null)}
    >
      {copied === 'ok' ? (
        <CheckIcon aria-hidden="true" />
      ) : copied === 'failed' ? (
        <X aria-hidden="true" />
      ) : (
        <Copy aria-hidden="true" />
      )}
    </button>
  );
}

const forkLabel = () => t({ id: 'sessions.thread.fork', defaultMessage: 'Fork from here' });
export const forkStepLabel = () =>
  t({ id: 'sessions.thread.forkStep', defaultMessage: 'Fork from before this step' });

type RollbackScope = 'both' | 'files' | 'conversation';

export function TurnActions(props: {
  sessionId: string;
  turnId: string;
  input: string;
  attachments: readonly DraftAttachment[];
  skills: readonly SkillRef[];
  refs: NonNullable<SessionTurn['refs']>;
  rollable: boolean;
  checkpointed: boolean;
  busy: boolean;
  sessions?: () => readonly WorkbenchSession[];
}) {
  const [reached, setReached] = useState<'pointer' | 'focus' | 'click' | null>(null);
  const [dialog, setDialog] = useState<'rollback' | 'rewrite' | 'fork' | null>(null);
  const [asked, setAsked] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (reached === 'focus') trigger.current?.focus();
  }, [reached]);
  const ask = (next: 'rollback' | 'rewrite' | 'fork') => {
    setDialog(next);
    setAsked(true);
  };
  const label = t({ id: 'sessions.screen.turnActions', defaultMessage: 'Turn actions' });
  const changes = props.rollable && props.checkpointed;
  const stuck = props.busy || !props.checkpointed;
  return (
    <div
      className="ss-macts"
      role="toolbar"
      aria-label={t({ id: 'sessions.thread.messageActions', defaultMessage: 'Message actions' })}
    >
      <CopyButton text={props.input} />
      {props.rollable && (
        <>
          <button
            type="button"
            className="ib ss-ab"
            aria-label={t({ id: 'sessions.thread.rewrite', defaultMessage: 'Rewrite and resend' })}
            disabled={stuck}
            onClick={() => ask('rewrite')}
          >
            <SquarePen aria-hidden="true" />
          </button>
          <button
            type="button"
            className="ib ss-ab"
            aria-label={t({ id: 'sessions.thread.rollback', defaultMessage: 'Roll back to here' })}
            disabled={stuck}
            onClick={() => ask('rollback')}
          >
            <Undo2 aria-hidden="true" />
          </button>
          <button
            type="button"
            className="ib ss-ab"
            aria-label={forkLabel()}
            disabled={!props.checkpointed}
            onClick={() => ask('fork')}
          >
            <GitFork aria-hidden="true" />
          </button>
        </>
      )}
      {reached ? (
        <Menu.Root defaultOpen={reached === 'click'}>
          <Menu.Trigger ref={trigger} className="ib ss-ab" aria-label={label}>
            <Ellipsis aria-hidden="true" />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner side="bottom" align="end" sideOffset={4} style={{ zIndex: 40 }}>
              <Menu.Popup className="wmenu pop">
                {changes && (
                  <Menu.Item
                    onClick={() => {
                      useTurnScope.getState().set(props.sessionId, props.turnId);
                      useShell.getState().openSession(props.sessionId, 'changes');
                    }}
                  >
                    {t({
                      id: 'sessions.screen.turnChanges',
                      defaultMessage: "View this turn's changes",
                    })}
                  </Menu.Item>
                )}
                <Menu.Item
                  onClick={() => useThreadFind.getState().show(props.sessionId, trigger.current)}
                >
                  {t({ id: 'sessions.thread.find', defaultMessage: 'Search in session' })}
                </Menu.Item>
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      ) : (
        <button
          type="button"
          className="ib ss-ab"
          aria-label={label}
          aria-haspopup="menu"
          onPointerEnter={() => setReached('pointer')}
          onFocus={() => setReached('focus')}
          onClick={() => setReached('click')}
        >
          <Ellipsis aria-hidden="true" />
        </button>
      )}
      {asked && (
        <>
          <RollbackDialog
            open={dialog === 'rollback' || dialog === 'rewrite'}
            rewrite={dialog === 'rewrite'}
            sessionId={props.sessionId}
            turnId={props.turnId}
            input={props.input}
            attachments={props.attachments}
            skills={props.skills}
            refs={props.refs}
            {...(props.sessions ? { sessions: props.sessions } : {})}
            onClose={() => setDialog(null)}
          />
          <ForkDialog
            open={dialog === 'fork'}
            sessionId={props.sessionId}
            before={props.turnId}
            input={props.input}
            attachments={props.attachments}
            skills={props.skills}
            refs={props.refs}
            onClose={() => setDialog(null)}
          />
        </>
      )}
    </div>
  );
}

export function ReplyActions(props: {
  sessionId: string;
  text: string;
  fork: { before: string | null } | null;
  merging: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState(false);
  return (
    <div
      className="ss-macts ss-racts"
      role="toolbar"
      aria-label={t({ id: 'sessions.thread.replyActions', defaultMessage: 'Reply actions' })}
    >
      <CopyButton text={props.text} />
      {props.fork && (
        <button
          type="button"
          className="ib ss-ab"
          aria-label={forkLabel()}
          disabled={props.fork.before === null && props.merging}
          onClick={() => {
            setOpen(true);
            setAsked(true);
          }}
        >
          <GitFork aria-hidden="true" />
        </button>
      )}
      {asked && props.fork && (
        <ForkDialog
          open={open}
          sessionId={props.sessionId}
          before={props.fork.before}
          input=""
          attachments={[]}
          skills={[]}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

export function CheckpointBack(props: { sessionId: string; turnId: string; busy: boolean }) {
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState(false);
  return (
    <>
      <button
        type="button"
        className="btn ghost sm"
        disabled={props.busy}
        onClick={() => {
          setOpen(true);
          setAsked(true);
        }}
      >
        {t({ id: 'sessions.thread.checkpointBack', defaultMessage: 'Go back here' })}
      </button>
      {asked && (
        <RollbackDialog
          open={open}
          rewrite={false}
          checkpoint
          sessionId={props.sessionId}
          turnId={props.turnId}
          input=""
          attachments={[]}
          skills={[]}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

export function ForkDialog(props: {
  open: boolean;
  sessionId: string;
  before: string | null;
  beforeSpan?: string;
  input: string;
  attachments: readonly DraftAttachment[];
  skills: readonly SkillRef[];
  refs?: NonNullable<SessionTurn['refs']>;
  onClose: () => void;
}) {
  const [text, setText] = useState(props.input);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const empty = text.trim() === '';

  const fork = async () => {
    if (busy || empty) return;
    setBusy(true);
    setError(null);
    const ids = props.attachments.map((a) => a.id);
    const result = await runCommand(
      'session.fork',
      {
        session_id: props.sessionId,
        ...(props.before ? { before_turn_id: props.before } : {}),
        ...(props.beforeSpan ? { before_span_id: props.beforeSpan } : {}),
        input: text.trim(),
        ...(ids.length ? { attachments: ids } : {}),
        ...(props.skills.length ? { skills: props.skills } : {}),
        ...(props.refs?.length ? { refs: props.refs } : {}),
      },
      null,
    ).catch(ipcFailed);
    setBusy(false);
    if (!result.ok) {
      setError(failureText(result.error));
      return;
    }
    props.onClose();
    const id = (result.value as { id?: unknown } | null)?.id;
    if (typeof id === 'string') useShell.getState().openSession(id);
  };

  return (
    <ConfirmDialog
      open={props.open}
      onOpenChange={(next) => {
        if (next) return;
        setError(null);
        props.onClose();
      }}
      title={props.beforeSpan ? forkStepLabel() : forkLabel()}
      description={
        props.beforeSpan
          ? t({
              id: 'sessions.thread.forkStepBody',
              defaultMessage:
                'Opens a new session in its own worktree with the current files and the conversation up to before this step. This session stays as it is.',
            })
          : props.before
            ? t({
                id: 'sessions.thread.forkBody',
                defaultMessage:
                  'Opens a new session in its own worktree with the files from before this turn and a record of the conversation before it. This session stays as it is.',
              })
            : t({
                id: 'sessions.thread.forkNowBody',
                defaultMessage:
                  'Opens a new session in its own worktree with the current files and a record of the conversation. This session stays as it is.',
              })
      }
      error={error}
      cancelClassName="btn ghost"
      cancelLabel={t({ id: 'sessions.parts.cancel', defaultMessage: 'Cancel' })}
      confirmClassName="btn pri"
      confirmLabel={t({ id: 'sessions.thread.forkConfirm', defaultMessage: 'Fork' })}
      onConfirm={() => void fork()}
      disabled={busy || empty}
      ariaDisabled
    >
      <textarea
        className="ss-fkta"
        rows={4}
        value={text}
        aria-label={t({
          id: 'sessions.thread.forkInput',
          defaultMessage: 'First message of the new session',
        })}
        onChange={(e) => setText(e.target.value)}
      />
    </ConfirmDialog>
  );
}

export function RollbackDialog(props: {
  open: boolean;
  rewrite: boolean;
  checkpoint?: boolean;
  copy?: { title: string; body: string };
  sessionId: string;
  turnId: string;
  input: string;
  attachments: readonly DraftAttachment[];
  skills: readonly SkillRef[];
  refs?: NonNullable<SessionTurn['refs']>;
  sessions?: () => readonly WorkbenchSession[];
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scope, setScope] = useState<RollbackScope>('both');
  const scoped = !props.copy;
  const rewrite = props.rewrite && scope !== 'files';

  const rollback = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await runCommand(
      'session.rollback',
      { session_id: props.sessionId, turn_id: props.turnId, scope: scoped ? scope : 'files' },
      revisionNow(props.sessionId),
    ).catch(ipcFailed);
    setBusy(false);
    if (!result.ok) {
      setError(failureText(result.error));
      return;
    }
    if (rewrite) {
      const listed = props.sessions?.() ?? [];
      const refs = (props.refs ?? []).flatMap((r) =>
        r.kind === 'session' ? listed.filter((s) => s.id === r.id) : [],
      );
      const github = (props.refs ?? []).flatMap((r): GithubRef[] =>
        r.kind === 'session' ? [] : [{ kind: r.kind, number: r.number, title: '' }],
      );
      usePrefill.getState().set(props.sessionId, {
        text: props.input,
        attachments: props.attachments,
        skills: props.skills,
        ...(refs.length ? { refs } : {}),
        ...(github.length ? { github } : {}),
      });
    }
    props.onClose();
  };

  return (
    <ConfirmDialog
      open={props.open}
      onOpenChange={(next) => {
        if (next) return;
        setError(null);
        props.onClose();
      }}
      title={
        props.copy
          ? props.copy.title
          : props.rewrite
            ? t({ id: 'sessions.screen.rewriteTitle', defaultMessage: 'Rewrite from here' })
            : props.checkpoint
              ? t({
                  id: 'sessions.thread.checkpointTitle',
                  defaultMessage: 'Go back to this checkpoint',
                })
              : t({
                  id: 'sessions.screen.rollbackTitle',
                  defaultMessage: 'Roll back to before this turn',
                })
      }
      description={
        props.copy
          ? props.copy.body
          : scope === 'files'
            ? t({
                id: 'sessions.screen.rollbackFilesBody',
                defaultMessage:
                  "The worktree's files and commits go back to where they were before this turn began; later changes are discarded, and the conversation stays as it is.",
              })
            : scope === 'conversation'
              ? t({
                  id: 'sessions.screen.rollbackConversationBody',
                  defaultMessage:
                    "The conversation goes back to before this turn, and the turns after it are discarded; the worktree's files stay as they are.",
                })
              : t({
                  id: 'sessions.screen.rollbackBothBody',
                  defaultMessage:
                    "The worktree's files and commits go back to where they were before this turn began, and the conversation goes back to before it too; later changes and turns are discarded.",
                })
      }
      error={error}
      cancelClassName="btn ghost"
      cancelLabel={t({ id: 'sessions.parts.cancel', defaultMessage: 'Cancel' })}
      confirmClassName="btn dng"
      confirmLabel={
        rewrite
          ? t({
              id: 'sessions.screen.rollbackRewrite',
              defaultMessage: 'Roll back and rewrite',
            })
          : t({ id: 'sessions.screen.rollback', defaultMessage: 'Roll back' })
      }
      onConfirm={() => void rollback()}
      disabled={busy}
      ariaDisabled
    >
      {scoped && (
        <RadioGroup<RollbackScope>
          className="seg ss-rbs"
          aria-label={t({
            id: 'sessions.screen.rollbackScope',
            defaultMessage: 'What to roll back',
          })}
          value={scope}
          onValueChange={setScope}
        >
          <Radio.Root value="both">
            {t({
              id: 'sessions.screen.rollbackBoth',
              defaultMessage: 'Files and conversation',
            })}
          </Radio.Root>
          <Radio.Root value="files">
            {t({ id: 'sessions.screen.rollbackFiles', defaultMessage: 'Files only' })}
          </Radio.Root>
          <Radio.Root value="conversation">
            {t({
              id: 'sessions.screen.rollbackConversation',
              defaultMessage: 'Conversation only',
            })}
          </Radio.Root>
        </RadioGroup>
      )}
    </ConfirmDialog>
  );
}
