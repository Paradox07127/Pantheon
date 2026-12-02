import type { SessionTurn } from '@pantheon/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import { find, mount, named, nodes, text, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector({}), { getState: () => ({}) }),
}));
import { DEFAULT_LOOK, setLook } from '@/data/layout';
import { DEFAULT_SESSION_DISPLAY, setSessionDisplay } from '@/data/session-display';
import type { DaemonEvent } from '@/data/sync';
import { buildTranscript, type ToolItem, type TranscriptItem } from '@/data/transcript';
import { Items } from '@/screens/sessions/parts';
import { ThreadTurn } from '@/screens/sessions/SessionsScreen';
import { zh } from './i18n-setup.js';

const turn = (extra: Partial<SessionTurn> = {}): SessionTurn => ({
  id: 'turn-1',
  revision: 1,
  project_id: 'project-a',
  session_id: 'session-a',
  input: 'Check the webhook',
  kind: 'send',
  delivery: 'delivered',
  state: 'completed',
  ...extra,
});
const event = (sequence: number, kind: string, payload: object, aggregate = 'session-a') =>
  ({
    sequence,
    event_id: `event-${sequence}`,
    kind,
    aggregate_id: aggregate,
    aggregate_revision: sequence,
    project_id: 'project-a',
    causation_id: 'cause',
    created_at: new Date(2026, 10, 12, 10, 7, sequence).getTime(),
    payload: { turn_id: 'turn-1', ...payload },
  }) as DaemonEvent;

const body = (tree: unknown, name: string) => {
  const node = named(tree as any, name);
  return mount(() => (node.type as (props: unknown) => ReactNode)(node.props) as ReactElement<any>);
};
const isTaskRow = (n: ReactElement<any>) =>
  typeof n.type === 'function' && n.type.name === 'TaskRow';
// Each task row's own row, drawn from the props the fan gave it.
const taskRows = (tree: unknown) =>
  nodes(tree as any)
    .filter(isTaskRow)
    .map((n) =>
      find(
        mount(() => (n.type as (props: unknown) => ReactNode)(n.props) as ReactElement<any>).value,
        (row) => row.props.className === 'ss-fanrow',
      ),
    );

beforeEach(() => {
  mock.board = { board: { sessions: [{ id: 'session-a', runtime: 'claude', revision: 3 }] } };
});
afterEach(() => {
  unmountAll();
  setLook(DEFAULT_LOOK);
  setSessionDisplay(DEFAULT_SESSION_DISPLAY);
  vi.unstubAllGlobals();
});

describe('subagents dispatched together', () => {
  const call = (id: string, extra: Partial<ToolItem>): ToolItem => ({
    kind: 'tool',
    id,
    name: 'Read',
    input: { file_path: '/repo/a.ts' },
    ...extra,
  });
  const run = () => [
    call('read-1', { ok: true, started_at: 0, completed_at: 100 }),
    call('task-1', {
      name: 'Task',
      input: {
        subagent_type: 'Explore',
        description: 'Find the body middleware',
        prompt: 'Find where the body parser is registered.',
      },
      ok: true,
      output: [{ type: 'text', text: 'It is registered in app.ts.' }],
      started_at: 1_000,
      completed_at: 4_000,
    }),
    call('task-2', {
      name: 'Agent',
      input: { subagent_type: 'migrator', description: 'Move the secrets table' },
      started_at: 1_500,
    }),
    call('child-1', { parent: 'task-1', ok: true, started_at: 1_200, completed_at: 1_300 }),
  ];
  const fan = () => {
    const tree = Items({
      items: run(),
      verbose: false,
      ended: false,
      folders: [],
      sessionId: 'session-a',
      owner: 'turn-1',
    });
    return { tree, fan: body(tree, 'SubagentFan') };
  };

  it('draws the dispatched agents as one group with a row each, and keeps the other calls apart', () => {
    const { tree, fan: shown } = fan();
    const plain = named(tree, 'ToolCalls');
    expect(plain.props.calls.map((c: ToolItem) => c.id)).toEqual(['read-1']);
    expect(text(find(shown.value, (n) => n.props.className === 'ss-fant'))).toBe('派出 2 个 agent');
    expect(text(find(shown.value, (n) => n.props.className === 'ss-fanc'))).toBe('1 / 2 完成');
    const rows = taskRows(shown.value);
    expect(rows.map((n) => n.props['aria-label'])).toEqual([
      '探查，Find the body middleware，成功，3.0 秒',
      'migrator，Move the secrets table，运行中',
    ]);
  });
});

describe('Codex subagents', () => {
  const collab = (
    id: string,
    tool: string,
    states: object,
    extra: Partial<ToolItem>,
  ): ToolItem => ({
    kind: 'tool',
    id,
    name: 'collabAgentToolCall',
    input: { tool, senderThreadId: 'main-thread', receiverThreadIds: [], prompt: null },
    ok: true,
    output: { agentsStates: states, status: 'completed' },
    ...extra,
  });
  // Codex completes a spawn once the agent is dispatched; only the spawn's output names its thread.
  const spawn = collab(
    'spawn-1',
    'spawnAgent',
    { 'child-thread': { status: 'pendingInit', message: null } },
    {
      input: {
        tool: 'spawnAgent',
        senderThreadId: 'main-thread',
        receiverThreadIds: [],
        prompt: 'Check the migrations.',
      },
      started_at: 1_000,
      completed_at: 1_100,
    },
  );
  const wait = (status: string, message: string | null) =>
    collab(
      'wait-1',
      'wait',
      { 'child-thread': { status, message } },
      { started_at: 1_200, completed_at: 9_000 },
    );
  const row = (items: TranscriptItem[]) => {
    const tree = Items({
      items,
      verbose: false,
      ended: false,
      folders: [],
      sessionId: 'session-a',
      owner: 'turn-1',
    });
    const shown = body(tree, 'SubagentFan').value;
    return {
      label: taskRows(shown)[0]!.props['aria-label'],
      done: text(find(shown, (n) => n.props.className === 'ss-fanc')),
      messages: nodes(shown)
        .filter((n) => typeof n.type === 'function' && n.type.name === 'AgentMessage')
        .map((n) => n.props.text),
    };
  };

  it('shows the agent done when a later wait says its thread completed, timed up to that wait, with its report', () => {
    const shown = row([
      spawn,
      { kind: 'text', text: 'Waiting for the agent.' },
      wait('completed', 'The migrations are in order.'),
    ]);
    expect(shown).toEqual({
      label: '协作代理，Check the migrations.，成功，8.0 秒',
      done: '1 / 1 完成',
      messages: ['Check the migrations.', 'The migrations are in order.'],
    });
  });
});
describe('notices in the thread', () => {
  const ended = (events: DaemonEvent[], retry = false) =>
    mount(() =>
      ThreadTurn({
        view: buildTranscript([turn()], events).turns[0]!,
        folders: [],
        status: { kind: 'ended', tool: null, since: null },
        fresh: new Set(),
        request: () => null,
        listed: null,
        retry,
      }),
    );

  it('shows the error of a failed turn and sends its input again from the retry', async () => {
    const commands: any[] = [];
    vi.stubGlobal('window', {
      pantheon: {
        command: vi.fn(async (command: any) => {
          commands.push(command);
          return { ok: true, value: {} };
        }),
      },
    });
    const failed = [event(1, 'turn.failed', { error: 'runtime exited with code 1' }, 'turn-1')];
    const notice = body(ended(failed, true).value, 'FailedNotice');
    expect(text(notice.value)).toContain('出错runtime exited with code 1');
    find(
      notice.value,
      (n) => n.type === 'button' && text(n) === zh('sessions.screen.retry'),
    ).props.onClick();
    await notice.flush();
    expect(commands).toMatchObject([
      {
        type: 'session.send',
        input: { session_id: 'session-a', input: 'Check the webhook' },
        expected_revision: 3,
      },
    ]);
    const plain = body(ended(failed).value, 'FailedNotice');
    expect(nodes(plain.value).some((n) => n.type === 'button')).toBe(false);
  });
});
