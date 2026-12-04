import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { Ellipsis, X } from 'lucide-react';
import {
  BOT_CAPABILITIES,
  BOT_TEMPLATES,
  type BotCapability,
  type BotTemplate,
  type DeliveryView,
  type WorkbenchSession,
} from '@pantheon/protocol';
import { Clip } from '../../components/Clip';
import { runtimeName } from '../../components/RuntimeGlyph';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { LoadError } from '../../components/LoadError';
import { Menu, MenuItem } from '../../components/Menu';
import { Skeleton } from '../../components/PanelBoundary';
import { Select } from '../../components/Select';
import { SessionStateIcon } from '../../components/SessionStateIcon';
import { Tip } from '../../components/Tip';
import { runCommand } from '../../data/commands';
import {
  useProjectBots,
  useProjectChannel,
  usePausedBots,
  type Bot,
  type ChannelMessage,
} from '../../data/project-channel';
import { useProjectQuery } from '../../data/project-read';
import { useRuntimeStatus } from '../../data/runtime-status';
import { t } from '../../i18n';
import { failureText } from '../../lib/daemon-text';
import { keyText } from '../../lib/shortcuts';
import { clockDayText, useNow } from '../../lib/time-text';

const DELIVERY_KINDS: ReadonlySet<string> = new Set(['delivery.created']);

export const channelTitle = () => t({ id: 'project.channel.title', defaultMessage: 'Channel' });

const capabilityName = (capability: BotCapability) =>
  t(
    {
      id: 'project.channel.capability',
      defaultMessage:
        '{capability, select, read {Read} channel {Channel} dispatch {Dispatch} delivery {Delivery} land {Land} answer {Answer} assign {Assign} other {{capability}}}',
    },
    { capability },
  );

const templateName = (template: BotTemplate) =>
  t(
    {
      id: 'project.channel.template',
      defaultMessage:
        '{template, select, coordinator {Coordinator} delivery {Delivery} triage {Triage} other {Blank}}',
    },
    { template },
  );

const skipText = (name: string, reason: NonNullable<ChannelMessage['skipped']>[number]['reason']) =>
  t(
    {
      id: 'project.channel.skipped',
      defaultMessage:
        '{reason, select, wake_limit {{name} was not woken: it reached its wake limit.} budget {{name} was not woken: the budget is used up.} other {{name} was not woken: it is not taking messages.}}',
    },
    { name, reason },
  );

function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const hit = /(?:^|[^\p{L}\p{N}_])@([^\s@]*)$/u.exec(text.slice(0, caret));
  if (!hit) return null;
  return { start: caret - hit[1]!.length - 1, query: hit[1]! };
}

export function ChannelComposer({
  projectId,
  bots,
  deliveryId = null,
  threadTitle = null,
  onPosted,
}: {
  projectId: string;
  bots: readonly Bot[];
  deliveryId?: string | null;
  threadTitle?: string | null;
  onPosted?: () => void;
}) {
  const [text, setText] = useState('');
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [closedAt, setClosedAt] = useState<number | null>(null);
  const [placed, setPlaced] = useState<{ at: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (placed) box.current?.setSelectionRange(placed.at, placed.at);
  }, [placed]);
  const mention = mentionAt(text, caret);
  const options =
    mention && mention.start !== closedAt
      ? bots
          .filter((bot) => bot.name.toLowerCase().startsWith(mention.query.toLowerCase()))
          .slice(0, 8)
      : [];
  const current = Math.min(active, options.length - 1);
  const listId = `channel-mentions-${projectId}`;
  const pick = (bot: Bot) => {
    if (!mention) return;
    const after = text.slice(caret);
    const inserted = '@' + bot.name + (after.startsWith(' ') ? '' : ' ');
    const at = mention.start + inserted.length;
    setText(text.slice(0, mention.start) + inserted + after);
    setCaret(at);
    setActive(0);
    setPlaced({ at });
  };
  const input = text.trim();
  const send = async () => {
    if (busy || !input) return;
    setBusy(true);
    setError(null);
    const result = await runCommand(
      'channel.post',
      { project_id: projectId, text, ...(deliveryId ? { delivery_id: deliveryId } : {}) },
      null,
    );
    setBusy(false);
    if (!result.ok) return setError(failureText(result.error));
    setText('');
    setCaret(0);
    onPosted?.();
  };
  const sendName = t({ id: 'project.channel.send', defaultMessage: 'Send' });
  return (
    <div className="ch-cmp">
      {options.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          className="mn pop ch-ac"
          aria-label={t({ id: 'project.channel.mentions', defaultMessage: 'Bots to mention' })}
        >
          {options.map((bot, index) => (
            <li
              key={bot.id}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === current}
              className="mn-row"
              data-highlighted={index === current ? '' : undefined}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(bot);
              }}
            >
              {bot.name}
            </li>
          ))}
        </ul>
      )}
      <div className="pj-box">
        <textarea
          ref={box}
          className="pj-ta"
          rows={2}
          aria-label={t({ id: 'project.channel.message', defaultMessage: 'Message to the bots' })}
          aria-autocomplete="list"
          aria-controls={options.length > 0 ? listId : undefined}
          aria-activedescendant={options.length > 0 ? `${listId}-${current}` : undefined}
          placeholder={
            threadTitle
              ? t(
                  { id: 'project.channel.replyIn', defaultMessage: 'Reply in {title}' },
                  { title: threadTitle },
                )
              : t({ id: 'project.channel.placeholder', defaultMessage: 'Message the channel' })
          }
          value={text}
          readOnly={busy}
          onChange={(e) => {
            setText(e.target.value);
            setCaret(e.target.selectionStart ?? e.target.value.length);
            setActive(0);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (options.length > 0) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const step = e.key === 'ArrowDown' ? 1 : -1;
                setActive((current + step + options.length) % options.length);
                return;
              }
              if ((e.key === 'Enter' && !(e.metaKey || e.ctrlKey)) || e.key === 'Tab') {
                e.preventDefault();
                pick(options[current]!);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setClosedAt(mention!.start);
                return;
              }
            }
            if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
            e.preventDefault();
            void send();
          }}
        />
        {error && (
          <div className="pj-cerr" role="alert">
            {error}
          </div>
        )}
        <div className="pj-cf">
          <button
            type="button"
            className="btn pri sm"
            aria-label={sendName}
            aria-busy={busy || undefined}
            disabled={busy || !input}
            onClick={() => void send()}
          >
            {sendName}
            <span className="kbd" aria-hidden="true">
              {keyText('Meta+Enter')}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}

const TEMPLATES = Object.keys(BOT_TEMPLATES) as BotTemplate[];

export function BotForm({
  projectId,
  bot,
  done,
}: {
  projectId: string;
  bot?: Bot;
  done: (changed: boolean) => void;
}) {
  const [template, setTemplate] = useState<BotTemplate>('blank');
  const [name, setName] = useState(bot?.name ?? '');
  const [fn, setFn] = useState(bot?.function ?? '');
  const [instructions, setInstructions] = useState(bot?.instructions ?? '');
  const [capabilities, setCapabilities] = useState<readonly BotCapability[]>(
    bot?.capabilities ?? [],
  );
  const { runtimes: listed, unavailable } = useRuntimeStatus('writer');
  const runtimes = listed.filter((r) => !unavailable[r]);
  const [picked, setPicked] = useState('');
  const runtime = runtimes.includes(picked) ? picked : (runtimes[0] ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameLabel = t({ id: 'project.channel.bot.name', defaultMessage: 'Name' });
  const fnLabel = t({ id: 'project.channel.bot.function', defaultMessage: 'Function' });
  const instructionsLabel = t({
    id: 'project.channel.bot.instructions',
    defaultMessage: 'Instructions',
  });
  const submit = async () => {
    if (busy || !name.trim()) return;
    setBusy(true);
    setError(null);
    const result = bot
      ? await runCommand(
          'bot.update',
          {
            project_id: projectId,
            bot_id: bot.id,
            name: name.trim(),
            function: fn.trim() || null,
            instructions: instructions.trim() || null,
            capabilities: BOT_CAPABILITIES.filter((c) => capabilities.includes(c)),
          },
          null,
        )
      : await runCommand(
          'bot.create',
          {
            project_id: projectId,
            template,
            name: name.trim(),
            ...(fn.trim() ? { function: fn.trim() } : {}),
            ...(runtime ? { runtime } : {}),
          },
          null,
        );
    setBusy(false);
    if (!result.ok) return setError(failureText(result.error));
    done(true);
  };
  return (
    <form
      className="ch-form"
      aria-label={
        bot
          ? t(
              { id: 'project.channel.bot.editTitle', defaultMessage: 'Edit {name}' },
              { name: bot.name },
            )
          : t({ id: 'project.channel.bot.new', defaultMessage: 'New bot' })
      }
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {!bot && (
        <Select<BotTemplate>
          aria-label={t({ id: 'project.channel.bot.template', defaultMessage: 'Template' })}
          value={template}
          disabled={busy}
          onChange={setTemplate}
          options={TEMPLATES.map((value) => ({ value, label: templateName(value) }))}
        />
      )}
      {!bot && runtimes.length > 0 && (
        <Select<string>
          aria-label={t({ id: 'project.channel.bot.runtime', defaultMessage: 'Runtime' })}
          value={runtime}
          disabled={busy}
          onChange={setPicked}
          options={runtimes.map((value) => ({ value, label: runtimeName(value) }))}
        />
      )}
      <input
        className="inp"
        aria-label={nameLabel}
        placeholder={nameLabel}
        value={name}
        readOnly={busy}
        onChange={(e) => setName(e.target.value)}
      />
      <input
        className="inp"
        aria-label={fnLabel}
        placeholder={fnLabel}
        value={fn}
        readOnly={busy}
        onChange={(e) => setFn(e.target.value)}
      />
      {bot && (
        <textarea
          className="inp pj-rf-txt"
          rows={3}
          aria-label={instructionsLabel}
          placeholder={instructionsLabel}
          value={instructions}
          readOnly={busy}
          onChange={(e) => setInstructions(e.target.value)}
        />
      )}
      {bot && (
        <div
          role="group"
          className="ch-caps"
          aria-label={t({ id: 'project.channel.bot.capabilities', defaultMessage: 'Capabilities' })}
        >
          {BOT_CAPABILITIES.map((capability) => (
            <label key={capability} className="chip">
              <input
                type="checkbox"
                checked={capabilities.includes(capability)}
                disabled={busy}
                onChange={(e) =>
                  setCapabilities(
                    e.target.checked
                      ? [...capabilities, capability]
                      : capabilities.filter((c) => c !== capability),
                  )
                }
              />
              {capabilityName(capability)}
            </label>
          ))}
        </div>
      )}
      {error && (
        <div className="pj-cerr" role="alert">
          {error}
        </div>
      )}
      <div className="pj-cf">
        <button type="button" className="btn sm" disabled={busy} onClick={() => done(false)}>
          {t({ id: 'project.channel.cancel', defaultMessage: 'Cancel' })}
        </button>
        <button type="submit" className="btn pri sm" disabled={busy || !name.trim()}>
          {bot
            ? t({ id: 'project.channel.bot.save', defaultMessage: 'Save' })
            : t({ id: 'project.channel.bot.create', defaultMessage: 'Create' })}
        </button>
      </div>
    </form>
  );
}

export function BotList({
  projectId,
  bots,
  paused,
  sessions,
  reload,
}: {
  projectId: string;
  bots: readonly Bot[];
  paused: ReadonlySet<string>;
  sessions: readonly WorkbenchSession[] | null;
  reload: () => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<Bot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const finish = (changed: boolean) => {
    setEditing(null);
    setCreating(false);
    if (changed) reload();
  };
  const remove = async (bot: Bot) => {
    setBusy(true);
    setError(null);
    const result = await runCommand('bot.remove', { project_id: projectId, bot_id: bot.id }, null);
    setBusy(false);
    if (!result.ok) return setError(failureText(result.error));
    setRemoving(null);
    reload();
  };
  return (
    <>
      <ul
        className="ch-bots"
        aria-label={t({ id: 'project.channel.bots', defaultMessage: 'Bots' })}
      >
        {bots.map((bot) => {
          if (editing === bot.id)
            return (
              <li key={bot.id}>
                <BotForm projectId={projectId} bot={bot} done={finish} />
              </li>
            );
          const session = bot.session_id ? sessions?.find((s) => s.id === bot.session_id) : null;
          return (
            <li key={bot.id} className="ch-bot" aria-label={bot.name}>
              <span className="ch-bot-ic">
                {session && <SessionStateIcon session={session} place="list" />}
              </span>
              <div className="ch-bot-main">
                <div className="ch-bot-head">
                  <span className="ch-bot-name">{bot.name}</span>
                  {bot.default && (
                    <span className="chip">
                      {t({ id: 'project.channel.bot.default', defaultMessage: 'Default' })}
                    </span>
                  )}
                  {paused.has(bot.id) && (
                    <span className="chip dv-state" data-state="you">
                      {t({ id: 'project.channel.bot.paused', defaultMessage: 'Paused' })}
                    </span>
                  )}
                </div>
                {bot.function && <Clip text={bot.function} className="ch-bot-fn" />}
                {bot.capabilities.length > 0 && (
                  <ul
                    className="ch-caps"
                    aria-label={t({
                      id: 'project.channel.bot.capabilities',
                      defaultMessage: 'Capabilities',
                    })}
                  >
                    {bot.capabilities.map((capability) => (
                      <li key={capability} className="chip">
                        {capabilityName(capability)}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <Menu
                align="end"
                label={t(
                  { id: 'project.channel.bot.actions', defaultMessage: 'Actions for {name}' },
                  { name: bot.name },
                )}
                trigger={
                  <button
                    type="button"
                    className="ib"
                    aria-label={t(
                      { id: 'project.channel.bot.actions', defaultMessage: 'Actions for {name}' },
                      { name: bot.name },
                    )}
                  >
                    <Ellipsis aria-hidden="true" />
                  </button>
                }
              >
                <MenuItem
                  onClick={() => {
                    setCreating(false);
                    setEditing(bot.id);
                  }}
                >
                  {t({ id: 'project.channel.bot.edit', defaultMessage: 'Edit' })}
                </MenuItem>
                {!bot.default && (
                  <MenuItem danger onClick={() => setRemoving(bot)}>
                    {t({ id: 'project.channel.bot.remove', defaultMessage: 'Delete' })}
                  </MenuItem>
                )}
              </Menu>
            </li>
          );
        })}
      </ul>
      {creating ? (
        <BotForm projectId={projectId} done={finish} />
      ) : (
        <button
          type="button"
          className="btn sm ch-new"
          onClick={() => {
            setEditing(null);
            setCreating(true);
          }}
        >
          {t({ id: 'project.channel.bot.new', defaultMessage: 'New bot' })}
        </button>
      )}
      {removing && (
        <ConfirmDialog
          open
          title={t(
            { id: 'project.channel.bot.removeTitle', defaultMessage: 'Delete {name}?' },
            { name: removing.name },
          )}
          onOpenChange={(open) => {
            if (!open && !busy) setRemoving(null);
          }}
          error={error}
          cancelClassName="btn"
          cancelLabel={t({ id: 'project.channel.cancel', defaultMessage: 'Cancel' })}
          confirmClassName="btn dng"
          confirmLabel={t({ id: 'project.channel.bot.remove', defaultMessage: 'Delete' })}
          disabled={busy}
          onConfirm={() => void remove(removing)}
        />
      )}
    </>
  );
}

export function Channel({
  projectId,
  sessions = null,
}: {
  projectId: string;
  sessions?: readonly WorkbenchSession[] | null;
}) {
  const [thread, setThread] = useState<string | null>(null);
  const channel = useProjectChannel(projectId, thread ?? undefined);
  const bots = useProjectBots(projectId);
  const deliveries = useProjectQuery<DeliveryView[]>(
    'project.deliveries',
    projectId,
    Array.isArray,
    undefined,
    { kinds: DELIVERY_KINDS },
  );
  const paused = usePausedBots(projectId);
  const now = useNow(60_000);
  const feed = useRef<HTMLOListElement>(null);
  const roster = bots.read?.bots ?? [];
  const all = channel.read?.messages ?? null;
  const shown = all;
  const last = shown?.at(-1);
  useEffect(() => {
    const list = feed.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [shown?.length, last?.id, last?.updated_at]);
  const botName = (id: string) =>
    roster.find((bot) => bot.id === id)?.name ??
    t({ id: 'project.channel.removedBot', defaultMessage: 'Removed bot' });
  const author = (m: ChannelMessage) =>
    m.author.kind === 'user'
      ? t({ id: 'project.channel.you', defaultMessage: 'You' })
      : m.author.kind === 'bot'
        ? botName(m.author.bot_id)
        : t({ id: 'project.channel.system', defaultMessage: 'System' });
  const threadTitle = (id: string) =>
    deliveries.read?.find((v) => v.delivery.id === id)?.delivery.title ?? id.slice(0, 8);
  const stamp = (at: number) => (
    <time className="ch-at" dateTime={new Date(at).toISOString()}>
      {clockDayText(at, now)}
    </time>
  );
  const threadChip = (m: ChannelMessage) => {
    const id = m.thread?.delivery_id;
    if (!id) return null;
    const title = threadTitle(id);
    return (
      <button
        type="button"
        className="chip ch-thread"
        aria-pressed={thread === id}
        aria-label={t(
          { id: 'project.channel.thread', defaultMessage: 'Thread {title}' },
          { title },
        )}
        onClick={() => setThread(thread === id ? null : id)}
      >
        {title}
      </button>
    );
  };
  const marks = (m: ChannelMessage) => {
    const reasons = [
      ...(m.truncated
        ? [
            t({
              id: 'project.channel.truncated',
              defaultMessage: 'Not delivered: too many bot replies in a row.',
            }),
          ]
        : []),
      ...(m.skipped ?? []).map((s) => skipText(botName(s.bot_id), s.reason)),
    ];
    if (!reasons.length) return null;
    const label = m.truncated
      ? t({ id: 'project.channel.notDelivered', defaultMessage: 'Not delivered' })
      : t({ id: 'project.channel.notWoken', defaultMessage: 'Not woken' });
    return (
      <Tip content={reasons.join(' ')}>
        <span className="chip dv-state" data-state="todo" tabIndex={0}>
          {label}
        </span>
      </Tip>
    );
  };
  return (
    <section className="pj-card ch-panel" aria-label={channelTitle()}>
      <div className="pj-ch">
        <h2 className="pj-h2">{channelTitle()}</h2>
        <Dialog.Close
          className="ib pj-end"
          aria-label={t({ id: 'project.channel.close', defaultMessage: 'Close channel' })}
        >
          <X className="ic-sm" aria-hidden="true" />
        </Dialog.Close>
      </div>
      {bots.error && <LoadError message={bots.error} onRetry={bots.reload} />}
      {bots.read && (
        <BotList
          projectId={projectId}
          bots={roster}
          paused={paused}
          sessions={sessions}
          reload={bots.reload}
        />
      )}
      {channel.error && <LoadError message={channel.error} onRetry={channel.reload} />}
      {!shown && !channel.error && <Skeleton />}
      {shown && shown.length === 0 && !thread && (
        <p className="ch-empty">
          {t({ id: 'project.channel.empty', defaultMessage: 'No messages yet.' })}
        </p>
      )}
      {shown && shown.length > 0 && (
        <ol
          ref={feed}
          className="ch-feed"
          aria-label={t({ id: 'project.channel.messages', defaultMessage: 'Channel messages' })}
        >
          {shown.map((m) =>
            m.progress ? (
              <li key={m.id} className="ch-prog">
                <span className="ch-who">{author(m)}</span>
                <Clip text={m.text} className="ch-prog-tx" />
                {stamp(m.updated_at ?? m.created_at)}
                {threadChip(m)}
              </li>
            ) : (
              <li key={m.id} className="ch-msg" data-author={m.author.kind}>
                <div className="ch-mh">
                  <span className="ch-who">{author(m)}</span>
                  {stamp(m.created_at)}
                  {threadChip(m)}
                </div>
                <p className="ch-tx">{m.text}</p>
                {marks(m)}
              </li>
            ),
          )}
        </ol>
      )}
      <ChannelComposer
        projectId={projectId}
        bots={roster}
        deliveryId={thread}
        threadTitle={thread ? threadTitle(thread) : null}
        onPosted={channel.reload}
      />
    </section>
  );
}

export function ChannelDrawer({
  open,
  onOpenChange,
  container,
  finalFocus,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  container: RefObject<HTMLElement | null>;
  finalFocus: RefObject<HTMLElement | null>;
  children?: ReactNode;
}) {
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => onOpenChange(next)}
      modal={false}
      disablePointerDismissal
    >
      <Dialog.Portal container={container}>
        <Dialog.Popup className="dl-drawer" aria-label={channelTitle()} finalFocus={finalFocus}>
          {children}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
