import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from 'react';
import { Copy, Folder, RefreshCw } from 'lucide-react';
import { StateGlyph, type GlyphName } from '../components/SessionStateIcon';
import { toast } from '../components/Toast';
import { useBoard } from '../data/board';
import { failureText } from '../lib/daemon-text';
import type { SyncStatus } from '../data/sync';
import { t } from '../i18n';
import { copyText } from '../lib/clipboard';
import { holdModifier } from '../lib/held-keys';
import { keyText, pressedKeys } from '../lib/shortcuts';
import './recover.css';

const RELOAD_KEYS = 'Meta+R';

function RecoverPage({
  glyph,
  role,
  children,
}: {
  glyph: GlyphName;
  role: 'alert' | 'status';
  children: ReactNode;
}) {
  return (
    <div className="rc-page">
      <main className="rc-pane">
        <div className="rc" role={role}>
          <span className="rc-mark" aria-hidden="true">
            <StateGlyph name={glyph} />
          </span>
          {children}
        </div>
      </main>
    </div>
  );
}

export function openLogs(): void {
  const bridge = window.pantheon;
  if (!bridge) return;
  void bridge
    .logsDir()
    .then((dir) => bridge.revealPath(dir))
    .then((result) => {
      if (!result.ok) toast({ title: failureText(result.error), kind: 'failure' });
    })
    .catch(() => {});
}

const logsButton = () =>
  window.pantheon && (
    <button type="button" className="btn ghost" onClick={openLogs}>
      <Folder aria-hidden="true" />
      {t({ id: 'recover.logs', defaultMessage: 'Open logs' })}
    </button>
  );

const crashText = (error: Error, componentStack: string | null): string =>
  [String(error), error.stack, componentStack?.trim()].filter(Boolean).join('\n\n');

export function CrashScreen({
  error,
  componentStack,
}: {
  error: Error;
  componentStack: string | null;
}) {
  useEffect(holdModifier, []);
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (pressedKeys(e) !== RELOAD_KEYS) return;
      e.preventDefault();
      location.reload();
    };
    window.addEventListener('keydown', down);
    return () => window.removeEventListener('keydown', down);
  }, []);
  return (
    <RecoverPage glyph="failed" role="alert">
      <span className="rc-t">
        {t({
          id: 'recover.crash.title',
          defaultMessage: 'The interface hit an error; reload to carry on',
        })}
      </span>
      <span className="rc-e">{String(error).split('\n')[0]}</span>
      <div className="rc-acts">
        <button type="button" className="btn pri" onClick={() => location.reload()}>
          <RefreshCw aria-hidden="true" />
          {t({ id: 'recover.crash.reload', defaultMessage: 'Reload' })}
          <span className="kbd hk">{keyText(RELOAD_KEYS)}</span>
        </button>
        <button
          type="button"
          className="btn ghost"
          onClick={() => void copyText(crashText(error, componentStack))}
        >
          <Copy aria-hidden="true" />
          {t({ id: 'recover.crash.copy', defaultMessage: 'Copy error details' })}
        </button>
        {logsButton()}
      </div>
      <span className="rc-n">
        {t({
          id: 'recover.crash.drafts',
          defaultMessage: 'Unsent drafts are kept and will be back in their boxes after reloading',
        })}
      </span>
    </RecoverPage>
  );
}

function rendererCrash(): Error | null {
  const crash = window.pantheon?.crashPage;
  if (!crash) return null;
  const error = new Error(
    t(
      {
        id: 'recover.crash.renderer',
        defaultMessage:
          'The interface process crashed twice within 10 seconds: {reason} (exit code {code})',
      },
      { reason: crash.reason, code: String(crash.exit_code) },
    ),
  );
  error.name = '';
  error.stack = undefined;
  return error;
}

export class RecoverBoundary extends Component<
  { children: ReactNode },
  { error: Error | null; componentStack: string | null }
> {
  state: { error: Error | null; componentStack: string | null } = {
    error: rendererCrash(),
    componentStack: null,
  };
  static getDerivedStateFromError(error: unknown): { error: Error } {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }
  componentDidCatch(_error: unknown, info: ErrorInfo) {
    this.setState({ componentStack: info.componentStack ?? null });
  }
  render() {
    const { error, componentStack } = this.state;
    if (!error) return this.props.children;
    return <CrashScreen error={error} componentStack={componentStack} />;
  }
}

export function DaemonDown({ status }: { status: SyncStatus }) {
  const retrying = status.state === 'connecting';
  const [reason, setReason] = useState(status.state === 'offline' ? status.reason : '');
  if (status.state === 'offline' && status.reason !== reason) setReason(status.reason);
  const [since, setSince] = useState<number | null>(null);
  const [now, setNow] = useState(0);
  if (retrying && since === null) {
    const start = Date.now();
    setSince(start);
    setNow(start);
  }
  const [starting, setStarting] = useState(false);
  if (!retrying && since !== null) {
    setSince(null);
    setStarting(false);
  }
  useEffect(() => {
    if (!retrying) return;
    const check = () => void window.pantheon?.daemonStarting().then(setStarting, () => {});
    check();
    const timer = setInterval(() => {
      setNow(Date.now());
      check();
    }, 1000);
    return () => clearInterval(timer);
  }, [retrying]);
  const seconds = since === null ? 0 : Math.max(0, Math.floor((now - since) / 1000));
  return (
    <RecoverPage glyph="idle" role={retrying ? 'status' : 'alert'}>
      <span className="rc-t">
        {t({
          id: 'recover.daemon.title',
          defaultMessage:
            'Cannot reach the daemon; sessions and changes are still on this computer',
        })}
      </span>
      {reason && <span className="rc-e">{reason}</span>}
      <div className="rc-acts">
        <button
          type="button"
          className="btn pri"
          disabled={retrying}
          onClick={() => useBoard.getState().reconnect()}
        >
          {retrying ? (
            <span className="rc-run" aria-hidden="true">
              <StateGlyph name="running" />
            </span>
          ) : (
            <RefreshCw aria-hidden="true" />
          )}
          {t({ id: 'recover.daemon.retry', defaultMessage: 'Retry' })}
        </button>
        {logsButton()}
      </div>
      {retrying && (
        <span className="rc-n rc-wait">
          {starting
            ? t(
                {
                  id: 'recover.daemon.starting',
                  defaultMessage:
                    'Starting the daemon, waited {seconds, plural, one {# second} other {# seconds}}',
                },
                { seconds },
              )
            : t(
                {
                  id: 'recover.daemon.waiting',
                  defaultMessage:
                    'Connecting to the daemon, waited {seconds, plural, one {# second} other {# seconds}}',
                },
                { seconds },
              )}
        </span>
      )}
    </RecoverPage>
  );
}

export function ConnectionGate({ children }: { children: ReactNode }) {
  const loaded = useBoard((s) => s.board !== null);
  const status = useBoard((s) => s.status);
  const [down, setDown] = useState(false);
  const shown = !loaded && (status.state === 'offline' || down);
  if (shown !== down) setDown(shown);
  return (
    <>
      <div className="rc-host" hidden={shown} inert={shown}>
        {children}
      </div>
      {shown && <DaemonDown status={status} />}
    </>
  );
}
