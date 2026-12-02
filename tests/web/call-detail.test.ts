import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DaemonEvent } from '@/data/sync';
import { find } from './web-hook-host.js';

const history = vi.hoisted(() => ({ events: [] as DaemonEvent[] }));
const shell = vi.hoisted(() => ({ openSession: vi.fn() }));
vi.mock('@/data/logs', async (actual) => ({
  ...(await actual<object>()),
  useEventHistory: (options: { key: string | null; keep: (e: DaemonEvent) => boolean }) => ({
    events: options.key === null ? null : history.events.filter(options.keep),
    error: null,
    reload: () => undefined,
  }),
}));
vi.mock('@/store', () => ({ useShell: { getState: () => shell } }));
import { CallDetail } from '@/screens/runtime/CallDetail';
import type { RunCall } from '@/screens/runtime/run-tree';
import { zh } from './i18n-setup.js';

const NOW = Date.UTC(2026, 10, 6, 12);

const call = (extra: Partial<RunCall> = {}): RunCall => ({
  id: 'a',
  kind: 'tool',
  name: 'Bash',
  status: 'error',
  start: NOW - 21_400,
  end: NOW,
  tokens: 3300,
  ...extra,
});

const event = (kind: string, payload: object): DaemonEvent => ({
  sequence: 1,
  event_id: `${kind}-${JSON.stringify(payload)}`,
  kind,
  aggregate_id: 'session-1',
  aggregate_revision: 1,
  project_id: 'project-1',
  causation_id: 'cause',
  created_at: NOW,
  payload,
});

const props = (extra: Partial<Parameters<typeof CallDetail>[0]> = {}) => ({
  call: call(),
  session: 'session-1',
  title: 'signature check',
  turn: 14,
  projectId: 'project-1',
  events: true,
  now: NOW,
  onClose: vi.fn(),
  onShowInTimeline: vi.fn(),
  ...extra,
});

const html = (p = props()) => renderToStaticMarkup(createElement(CallDetail, p));
const button = (p: ReturnType<typeof props>, label: string) =>
  find(CallDetail(p), (n) => n.type === 'button' && n.props['aria-label'] === label);

beforeEach(() => {
  history.events = [
    event('agent.tool.started', {
      tool_call_id: 'a',
      name: 'Bash',
      input: { command: 'pnpm test webhook' },
    }),
    event('agent.tool.completed', {
      tool_call_id: 'a',
      ok: false,
      output: '✗ replay\n    expected 409, got 200\nTests  1 failed',
    }),
  ];
});
afterEach(() => {
  vi.unstubAllGlobals();
  shell.openSession.mockReset();
});

describe('call detail panel', () => {
  it('shows the input as its one-line command and copies that command', () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const p = props();
    const markup = html(p);
    expect(markup).toContain(
      '<span class="cap">输入</span><pre class="cd-code">pnpm test webhook</pre>',
    );
    expect(markup).not.toContain('&quot;command&quot;');
    button(p, zh('runs.detail.copy')).props.onClick();
    expect(writeText).toHaveBeenCalledWith('pnpm test webhook');
  });
});
