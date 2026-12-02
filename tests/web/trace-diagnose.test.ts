import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import type { RuntimeDiagnostics, RuntimeFinding, RuntimeReviewHistory } from '@pantheon/domain';
import { find, mount, named, nodes, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({
  shell: {} as any,
  spans: [] as unknown[],
  traceReads: [] as (string | null)[][],
}));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign(
    (selector?: (state: unknown) => unknown) =>
      selector?.({ board: { projects: [{ id: 'project-a' }] } }),
    { getState: () => ({ refresh() {} }) },
  ),
}));
vi.mock('@/data/current-project', async (actual) => ({
  ...(await actual<object>()),
  useCurrentProject: Object.assign(
    (selector: (state: { projectId: string | null }) => unknown) =>
      selector({ projectId: 'project-a' }),
    { subscribe: () => () => undefined },
  ),
}));
vi.mock('@/data/trace', () => ({
  useSessionTrace: (projectId: string | null, laneKey: string | null) => {
    mock.traceReads.push([projectId, laneKey]);
    return { data: { spans: mock.spans }, loading: false, error: null, reload() {} };
  },
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector(mock.shell), {
    getState: () => mock.shell,
  }),
}));
import { AnalyzeMenu } from '@/screens/trace/AnalyzeMenu';
import { RuntimePanel } from '@/screens/trace/RuntimeDiagnostics';

const at = (hours: number, minutes: number, seconds = 0) =>
  new Date(2026, 10, 13, hours, minutes, seconds).getTime();

const finding = (id: string, patch: Partial<RuntimeFinding> = {}): RuntimeFinding => ({
  id,
  kind: 'approval',
  layer: 'human',
  source: 'daemon',
  at: at(10, 30),
  lane_key: `lane-${id}`,
  duration_ms: 360_000,
  evidence_ids: [],
  ...patch,
});

const FINDINGS = [
  finding('f-approval', { ongoing: true }),
  finding('f-gate', { kind: 'gate', layer: 'harness', duration_ms: 180_000, ongoing: true }),
  finding('f-slow', {
    kind: 'slow_tool',
    layer: 'tool',
    tool_category: 'shell',
    duration_ms: 48_200,
    at: at(10, 30, 15),
    started_at: at(10, 29, 27),
    parent_inferred: true,
  }),
];

const diagnostics = (patch: Partial<RuntimeDiagnostics> = {}): RuntimeDiagnostics => ({
  from: at(9, 0),
  to: at(10, 39),
  events_read: 2318,
  tools_timed: 375,
  tools_untimed: 37,
  partial: false,
  native: 'included',
  findings: FINDINGS,
  ...patch,
});

const REVIEW: RuntimeReviewHistory = {
  session_id: 'analysis-a',
  runtime: 'claude',
  from: at(9, 0),
  to: at(10, 20),
  created_at: at(10, 24),
  state: 'running',
};

let command: ReturnType<typeof vi.fn>;
beforeEach(() => {
  command = vi.fn(async () => ({ ok: true, value: { session_id: 'analysis-b' } }));
  mock.shell = { openSession: vi.fn() };
  vi.stubGlobal('window', { pantheon: { command } });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

function panel(extra: Partial<Parameters<typeof RuntimePanel>[0]> = {}) {
  const props: Parameters<typeof RuntimePanel>[0] = {
    overview: null,
    diagnostics: diagnostics(),
    reviews: [REVIEW],
    stale: false,
    titleOf: (lane) => `session of ${lane}`,
    onEvidence: vi.fn(),
    onAllTime: vi.fn(),
    ...extra,
  };
  return { h: mount(() => RuntimePanel(props) as ReactElement<any>), props };
}

const byRole = (tree: unknown, role: string) =>
  nodes(tree as ReactElement).filter((n) => n.props.role === role);
/** A nested part without hooks, rendered from its element. */
const inner = (tree: unknown, name: string) => {
  const element = named(tree as ReactElement, name);
  return (element.type as (props: object) => ReactElement<any>)(element.props);
};
describe('diagnose findings', () => {
  it('selects a finding when its row is pressed and shows its detail beside the list', () => {
    const { h, props } = panel();
    expect(nodes(h.value).some((n) => (n.type as any)?.name === 'FindingDetail')).toBe(false);
    byRole(inner(h.value, 'FindingTable'), 'option')[2]!.props.onClick();
    h.render();
    expect(
      byRole(inner(h.value, 'FindingTable'), 'option').map((row) => row.props['aria-selected']),
    ).toEqual([false, false, true]);
    const detail = named(h.value, 'FindingDetail');
    expect(detail.props.finding).toBe(FINDINGS[2]);
    expect(detail.props.title).toBe('session of lane-f-slow');
    expect(props.onEvidence).not.toHaveBeenCalled();
    detail.props.onShowInTimeline();
    expect(props.onEvidence).toHaveBeenCalledWith(FINDINGS[2]);
    detail.props.onClose();
    h.render();
    expect(nodes(h.value).some((n) => (n.type as any)?.name === 'FindingDetail')).toBe(false);
  });
});

describe('analysis menu', () => {
  function menu(extra: Partial<Parameters<typeof AnalyzeMenu>[0]> = {}) {
    const props: Parameters<typeof AnalyzeMenu>[0] = {
      projectId: 'project-a',
      diagnostics: diagnostics(),
      runtimes: ['claude', 'codex'],
      windowText: '09:00 – 10:39',
      stale: false,
      ...extra,
    };
    return { h: mount(() => AnalyzeMenu(props) as ReactElement<any>), props };
  }
  const groups = (tree: unknown) =>
    nodes(tree as ReactElement).filter((n) => (n.type as any)?.name === 'MenuGroup');
  const choice = (group: ReactElement<any>) =>
    find(group, (n) => (n.type as any)?.name === 'MenuRadioGroup');
  const start = (tree: unknown) =>
    find(tree as ReactElement, (n) => n.props.className === 'btn am-start');
  const root = (tree: unknown) => find(tree as ReactElement, (n) => 'onOpenChange' in n.props);
  it('starts an analysis of the window with the chosen runtime, then opens it', async () => {
    const { h } = menu();
    root(h.value).props.onOpenChange(true);
    choice(groups(h.value)[0]!).props.onChange('codex');
    h.render();
    start(h.value).props.onClick();
    await h.flush();
    expect(command.mock.calls.map(([c]: any[]) => [c.type, c.input])).toEqual([
      [
        'trace.reflect',
        {
          project_id: 'project-a',
          runtime: 'codex',
          from: at(9, 0),
          to: at(10, 39),
        },
      ],
    ]);
    expect(mock.shell.openSession).toHaveBeenCalledWith('analysis-b');
    expect(root(h.value).props.open).toBe(false);
  });
});
