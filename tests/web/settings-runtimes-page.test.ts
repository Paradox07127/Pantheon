import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { BridgeResult, RuntimeStatus } from '@pantheon/protocol';
import { HookHost, find, mount as host, nodes, text, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ toasts: [] as unknown[] }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
vi.mock('@/components/Toast', async (actual) => ({
  ...(await actual<object>()),
  toast: (options: unknown) => void mock.toasts.push(options),
}));
import { useBoard } from '@/data/board';
import { HarnessPage } from '@/screens/settings/HarnessPage';
import { Row } from '@/screens/settings/parts';
import { useSettingsView } from '@/screens/settings/view';
import { zh } from './i18n-setup.js';

type Command = { type: string; input: Record<string, unknown> };

const project = { id: 'alpha', revision: 1, name: 'Alpha app', roots: ['/work/alpha'] };
const bridge = {
  answers: {} as Record<string, unknown>,
  commandAnswer: { ok: true, value: {} } as BridgeResult<unknown>,
  queries: [] as { method: string; params?: Record<string, string> }[],
  commands: [] as Command[],
  async query(method: string, params?: Record<string, string>): Promise<BridgeResult<unknown>> {
    bridge.queries.push({ method, params });
    return method in bridge.answers
      ? { ok: true, value: bridge.answers[method] }
      : { ok: false, error: { code: 'unknown_route', message: method } };
  },
  async command(command: Command): Promise<BridgeResult<unknown>> {
    bridge.commands.push(command);
    return bridge.commandAnswer;
  },
  async runtimeLogin(): Promise<BridgeResult<void>> {
    return { ok: true, value: undefined };
  },
};

const status = (runtime: string, extra: Partial<RuntimeStatus> = {}): RuntimeStatus => ({
  runtime,
  enabled: true,
  installed: true,
  version: '2.1.312',
  min_version: '2.1.312',
  version_ok: true,
  auth: { state: 'ok', email: 'dev@example.com', plan: 'max' },
  checked_at: new Date(Date.now() - 3 * 60_000).toISOString(),
  capabilities: {
    write_isolation: { status: 'supported', evidence: 'probe' },
    text_execution: { status: 'supported', evidence: 'probe' },
    read_isolation: { status: 'supported', evidence: 'probe' },
  },
  ...extra,
});

const account = zh('settings.runtimes.account');
async function mount<T>(body: () => T) {
  const h = host(body);
  await h.flush();
  return h;
}
const page = (projectId: string | null = null) => mount(() => HarnessPage({ projectId }));
const tree = (h: HookHost<any>) => h.value as ReactNode;
const group = (t: ReactNode, name: string) =>
  find(t, (n) => n.props.role === 'group' && n.props['aria-label'] === name);
const row = (t: ReactNode, label: string) =>
  find(t, (n) => n.type === Row && n.props.label === label);
const buttons = (t: ReactNode, label: string) =>
  nodes(t).filter((n) => n.type === 'button' && text(n.props.children) === label);

beforeEach(() => {
  bridge.answers = {};
  bridge.commandAnswer = { ok: true, value: {} };
  bridge.queries = [];
  bridge.commands = [];
  mock.toasts = [];
  vi.stubGlobal('window', { pantheon: bridge });
  vi.stubGlobal('localStorage', {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  });
  useBoard.setState({
    board: { cursor: 1, projects: [project], sessions: [] },
    status: { state: 'live' },
  } as never);
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
  useBoard.setState({ board: null });
  useSettingsView.setState({ open: false, page: 'general' });
});

describe('runtimes page groups', () => {
  it('shows the account with its plan and that it is connected', async () => {
    bridge.answers['runtime.status'] = [status('claude')];
    const h = await page();
    const shown = text(row(group(tree(h), 'Claude'), account));
    expect(shown).toContain('dev@example.com');
    expect(shown).toContain('max');
    expect(shown).toContain(zh('settings.runtimes.connected'));
  });

  it('says a signed-out account is not signed in and offers the login there', async () => {
    bridge.answers['runtime.status'] = [status('codex', { auth: { state: 'logged_out' } })];
    const h = await page();
    const shown = row(group(tree(h), 'Codex'), account);
    expect(text(shown)).toContain(zh('settings.runtimes.signedOut'));
    expect(buttons(shown, zh('settings.harness.logIn'))).toHaveLength(1);
  });

  it('publishes Claude artifacts by default and saves the switch turned off, a switch only Claude has', async () => {
    bridge.answers['runtime.status'] = [status('claude'), status('codex')];
    const h = await page();
    const label = zh('settings.harness.artifacts');
    const publish = () => find(group(tree(h), 'Claude'), (n) => n.props['aria-label'] === label);
    expect(publish().props.checked).toBe(true);
    expect(nodes(group(tree(h), 'Codex')).some((n) => n.props['aria-label'] === label)).toBe(false);
    bridge.answers['runtime.status'] = [status('claude', { artifacts: false }), status('codex')];
    publish().props.onChange({ target: { checked: false } });
    await h.flush();
    await h.flush();
    expect(bridge.commands.map((c) => c.input)).toEqual([{ runtime: 'claude', artifacts: false }]);
    expect(publish().props.checked).toBe(false);
  });

  it('offers a switch to allow a runtime without verified write isolation, and none to Claude or Codex', async () => {
    const unverified = {
      write_isolation: { status: 'unsupported' as const, evidence: 'probe' },
      text_execution: { status: 'supported' as const, evidence: 'probe' },
    };
    const statuses = (extra: Partial<RuntimeStatus> = {}) => [
      status('claude'),
      status('codex'),
      status('grok', { capabilities: unverified, ...extra }),
    ];
    bridge.answers['runtime.status'] = statuses();
    const h = await page();
    const label = zh('settings.runtimes.unverifiedIsolation');
    const labelled = (n: ReactElement<any>) => n.props['aria-label'] === label;
    const allow = () => find(group(tree(h), 'grok'), (n) => n.type === 'input' && labelled(n));
    expect(allow().props.checked).toBe(false);
    for (const name of ['Claude', 'Codex'])
      expect(nodes(group(tree(h), name)).some(labelled)).toBe(false);
    bridge.answers['runtime.status'] = statuses({ unverified_isolation: true });
    allow().props.onChange({ target: { checked: true } });
    await h.flush();
    await h.flush();
    expect(bridge.commands.map(({ type, input }) => ({ type, input }))).toEqual([
      { type: 'runtime.config.set', input: { runtime: 'grok', unverified_isolation: true } },
    ]);
    expect(allow().props.checked).toBe(true);
  });
});
