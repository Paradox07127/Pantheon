import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConnectionsStatus, RuntimeStatus } from '@pantheon/protocol';
import { compareRuntimes } from '../components/RuntimeGlyph';
import { t } from '../i18n';
import { useBoard } from './board';
import { failureText, reasonText } from '../lib/daemon-text';
import { readQuery } from './workbench-sessions';
import type { DaemonEvent } from './sync';

type RuntimeStatusRead =
  | { state: 'loading' }
  | { state: 'ready'; statuses: RuntimeStatus[] }
  | { state: 'failed'; text: string };

export function unavailableReason(status: RuntimeStatus): string | null {
  if (!status.enabled) return t({ id: 'data.runtimeStatus.disabled', defaultMessage: 'Disabled' });
  if (!status.installed)
    return t({ id: 'data.runtimeStatus.notInstalled', defaultMessage: 'Not installed' });
  if (status.version_ok === false)
    return t(
      { id: 'data.runtimeStatus.versionBelow', defaultMessage: 'Version below {version}' },
      { version: status.min_version },
    );
  if (status.auth.state === 'logged_out')
    return t({ id: 'data.runtimeStatus.loggedOut', defaultMessage: 'Not signed in' });
  if (status.auth.state === 'unsupported_channel')
    return t({
      id: 'data.runtimeStatus.notSubscription',
      defaultMessage: 'Not signed in with a subscription account',
    });
  return null;
}

export const versionNumber = (version: string): string =>
  /\d+\.\d+\.\d+/.exec(version)?.[0] ?? version;

export type SessionKind = 'writer' | 'reviewer' | 'text';

export const supports = (status: RuntimeStatus, capability: string) =>
  status.capabilities?.[capability]?.status === 'supported';

function kindReason(status: RuntimeStatus, kind: SessionKind): string | null {
  if (!status.capabilities || status.unverified_isolation === true) return null;
  if (kind === 'writer')
    return supports(status, 'write_isolation')
      ? null
      : t({
          id: 'data.runtimeStatus.noWriteIsolation',
          defaultMessage: 'Write isolation not verified',
        });
  if (!supports(status, 'text_execution'))
    return t({
      id: 'data.runtimeStatus.noTextExecution',
      defaultMessage: 'Text execution not verified',
    });
  if (kind === 'reviewer' && !supports(status, 'read_isolation'))
    return t({
      id: 'data.runtimeStatus.noReadIsolation',
      defaultMessage: 'Read isolation not verified',
    });
  return null;
}

export const sessionKinds = (status: RuntimeStatus): SessionKind[] =>
  status.enabled && status.capabilities
    ? (['writer', 'reviewer', 'text'] as const).filter((kind) => kindReason(status, kind) === null)
    : [];

export async function readStatus(refresh: boolean): Promise<RuntimeStatusRead> {
  if (!window.pantheon) return { state: 'failed', text: reasonText('bridge_unavailable') };
  const result = await readQuery('runtime.status', refresh ? { refresh: 'true' } : {});
  if (!result.ok) return { state: 'failed', text: failureText(result.error) };
  const value = result.value as Partial<RuntimeStatus>[] | null;
  if (
    !Array.isArray(value) ||
    !value.every(
      (s) =>
        typeof s?.runtime === 'string' &&
        typeof s.enabled === 'boolean' &&
        typeof s.installed === 'boolean' &&
        typeof s.auth?.state === 'string',
    )
  )
    return {
      state: 'failed',
      text: failureText({ code: 'bad_response', message: 'runtime.status result is incomplete' }),
    };
  return { state: 'ready', statuses: value as RuntimeStatus[] };
}

const EVERY_MS = 5 * 60_000;
const NONE: Readonly<Record<string, string>> = {};

const NO_RUNTIMES: readonly string[] = [];

export const listedRuntime = (status: RuntimeStatus): boolean => status.handshake !== false;

const installedOf = (statuses: readonly RuntimeStatus[]) =>
  statuses.filter((s) => s.installed && listedRuntime(s)).map((s) => s.runtime);

let lastInstalled: readonly string[] = NO_RUNTIMES;

export function offeredRuntimes(
  read: RuntimeStatusRead,
  keep: readonly (string | null | undefined)[],
): string[] {
  const installed = read.state === 'ready' ? installedOf(read.statuses) : lastInstalled;
  const kept = keep.filter((r): r is string => !!r);
  return [...new Set([...installed, ...kept])].sort(compareRuntimes);
}

function connectionTrigger(events: readonly DaemonEvent[]): number {
  return (
    events.findLast(
      (e) => e.kind === 'runtime.connection_changed' || e.kind === 'runtime.handshake_changed',
    )?.sequence ?? 0
  );
}

const statusReaders = new Set<(next: RuntimeStatusRead) => void>();
let statusAsked = 0;
let statusForced: Promise<void> | null = null;
let statusPlain: { done: Promise<void>; seen: number } | null = null;

function runtimeChoices(
  read: RuntimeStatusRead,
  kind?: SessionKind,
): { runtimes: readonly string[]; unavailable: Readonly<Record<string, string>> } {
  const unavailable =
    read.state === 'ready'
      ? Object.fromEntries(
          read.statuses.flatMap((s) => {
            const why = unavailableReason(s) ?? (kind ? kindReason(s, kind) : null);
            return why ? [[s.runtime, why]] : [];
          }),
        )
      : NONE;
  const runtimes =
    read.state === 'ready'
      ? read.statuses
          .filter(listedRuntime)
          .map((s) => s.runtime)
          .sort(compareRuntimes)
      : NO_RUNTIMES;
  return { runtimes, unavailable };
}

export function useRuntimeStatus(kind?: SessionKind) {
  const [read, setRead] = useState<RuntimeStatusRead>({ state: 'loading' });
  const changed = useBoard((s) => connectionTrigger(s.events));
  const seen = useRef(changed);
  const load = useCallback((refresh: boolean, join = false) => {
    if (!refresh && statusForced) return statusForced;
    if (join && !refresh && statusPlain?.seen === seen.current) return statusPlain.done;
    const at = ++statusAsked;
    const done: Promise<void> = readStatus(refresh).then((next) => {
      if (statusForced === done) statusForced = null;
      if (statusPlain?.done === done) statusPlain = null;
      if (at !== statusAsked) return;
      if (next.state === 'ready') lastInstalled = installedOf(next.statuses);
      for (const reader of statusReaders) reader(next);
    });
    if (refresh) statusForced = done;
    else statusPlain = { done, seen: seen.current };
    return done;
  }, []);
  useEffect(() => {
    statusReaders.add(setRead);
    void load(false, true);
    const timer = setInterval(() => void load(false, true), EVERY_MS);
    return () => {
      clearInterval(timer);
      statusReaders.delete(setRead);
      if (statusReaders.size === 0) statusPlain = null;
    };
  }, [load]);
  useEffect(() => {
    if (seen.current === changed) return;
    seen.current = changed;
    void load(false, true);
  }, [changed, load]);
  const { runtimes, unavailable } = runtimeChoices(read, kind);
  const disconnected =
    read.state === 'ready'
      ? read.statuses.filter((s) => unavailableReason(s) !== null).map((s) => s.runtime)
      : NO_RUNTIMES;
  return {
    read,
    runtimes,
    unavailable,
    disconnected,
    refresh: () => void load(true),
    reload: () => load(false),
  };
}

type ConnectionsRead =
  | { state: 'loading' }
  | ({ state: 'ready' } & Pick<ConnectionsStatus, 'github'> &
      Partial<Omit<ConnectionsStatus, 'github'>>)
  | { state: 'failed'; text: string };

async function readConnections(refresh: boolean): Promise<ConnectionsRead> {
  if (!window.pantheon) return { state: 'failed', text: reasonText('bridge_unavailable') };
  const result = await readQuery('connections.status', refresh ? { refresh: 'true' } : {});
  if (!result.ok) return { state: 'failed', text: failureText(result.error) };
  const value = result.value as Partial<ConnectionsStatus> | null;
  const github = value?.github;
  if (typeof github?.state !== 'string' || typeof github.installed !== 'boolean')
    return {
      state: 'failed',
      text: failureText({
        code: 'bad_response',
        message: 'connections.status result is incomplete',
      }),
    };
  return {
    state: 'ready',
    github,
    huggingface: value?.huggingface,
    cloudflare: value?.cloudflare,
  };
}

const connectionsReaders = new Set<(next: ConnectionsRead) => void>();
let connectionsAsked = 0;
let connectionsForced = 0;

export function useConnectionsStatus() {
  const [read, setRead] = useState<ConnectionsRead>({ state: 'loading' });
  const [checking, setChecking] = useState(false);
  const load = useCallback((refresh: boolean) => {
    if (!refresh && connectionsForced) return;
    const at = ++connectionsAsked;
    if (refresh) connectionsForced = at;
    setChecking(refresh);
    void readConnections(refresh).then((next) => {
      if (connectionsForced === at) connectionsForced = 0;
      if (at === connectionsAsked) for (const reader of connectionsReaders) reader(next);
    });
  }, []);
  useEffect(() => {
    const reader = (next: ConnectionsRead) => {
      setRead(next);
      setChecking(false);
    };
    connectionsReaders.add(reader);
    load(false);
    return () => {
      connectionsReaders.delete(reader);
    };
  }, [load]);
  return { read, checking, refresh: () => load(true) };
}
