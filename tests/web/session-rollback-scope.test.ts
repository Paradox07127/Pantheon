import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { SessionTurn } from '@pantheon/domain';
import type { WorkbenchSession } from '@pantheon/protocol';
import { HookHost, find, named, nodes, text, mount, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ board: {} as any, shell: {} as any }));
vi.mock('react', async (actual) =>
  (await import('./web-hook-host.js')).reactMock(actual, { layoutEffect: true }),
);
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector(mock.board), {
    getState: () => mock.board,
  }),
}));
vi.mock('@/store', () => ({
  useShell: Object.assign((selector: any) => selector(mock.shell), {
    getState: () => mock.shell,
  }),
}));
vi.mock('@/data/facts-read', async (actual) => ({
  ...(await actual<object>()),
  useFactsRead: () => ({ read: null, error: null, loading: false, reload() {} }),
}));
vi.mock('@/data/logs', async (actual) => ({
  ...(await actual<object>()),
  useEventHistory: () => ({ events: [], error: null, reload() {} }),
}));
import { buildTranscript } from '@/data/transcript';
import { Items, usePrefill } from '@/screens/sessions/parts';
import { ThreadTurn } from '@/screens/sessions/SessionsScreen';
import { RollbackDialog } from '@/screens/sessions/TurnMenu';
import { zh } from './i18n-setup.js';

const listed = (extra: Partial<WorkbenchSession> = {}): WorkbenchSession => ({
  id: 'session-a',
  created_at: '2026-11-14T09:00:00.000Z',
  title: 'Signed callbacks',
  runtime: 'claude',
  model: null,
  effort: null,
  permission_mode: 'ask',
  workspace_id: 'workspace-a',
  workspace_kind: 'linked_worktree',
  state: 'idle',
  waiting: 0,
  reconciling: false,
  stopping: false,
  last_activity_at: '2026-11-14T09:00:00.000Z',
  changes: null,
  merge: null,
  ...extra,
});
const sessionTurn = (extra: Partial<SessionTurn> = {}): SessionTurn =>
  ({
    id: 'turn-a',
    project_id: 'project-a',
    session_id: 'session-a',
    revision: 1,
    created_at: 1,
    updated_at: 1,
    input: 'Verify the callback signature',
    state: 'completed',
    ...extra,
  }) as SessionTurn;
const toolStarted = {
  sequence: 1,
  event_id: 'event-1',
  kind: 'agent.tool.started',
  aggregate_id: 'session-a',
  aggregate_revision: 1,
  project_id: 'project-a',
  causation_id: 'cause',
  created_at: 1_000,
  payload: {
    turn_id: 'turn-a',
    tool_call_id: 'call-a',
    name: 'Bash',
    input: { command: 'pnpm test' },
  },
};

let commands: { type: string; input: unknown; expected_revision: number | null }[];
let answers: Record<string, unknown>;
/** The body of a component the tree holds as an element. */
const body = (tree: unknown, name: string) => {
  const node = named(tree as any, name);
  return mount(() => (node.type as (props: unknown) => ReactNode)(node.props));
};
const button = (tree: unknown, label: string): ReactElement<any> =>
  find(tree as any, (n) => n.type === 'button' && n.props['aria-label'] === label);

beforeEach(() => {
  commands = [];
  answers = {};
  mock.board = {
    board: {
      sessions: [{ id: 'session-a', revision: 7, runtime: 'claude', project_id: 'project-a' }],
      session_turns: [],
      projects: [],
      workspaces: [],
      cursor: 1,
    },
    events: [],
    status: { state: 'live' },
    resync: 0,
    refresh() {},
  };
  mock.shell = { openSession: vi.fn() };
  usePrefill.setState({ prefill: {} });
  vi.stubGlobal('window', {
    pantheon: {
      command: vi.fn(async (command: any) => {
        commands.push(command);
        return { ok: true, value: {} };
      }),
      query: vi.fn(async (method: string) => ({ ok: true, value: answers[method] ?? [] })),
    },
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal('document', { activeElement: null });
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

describe('what a rollback puts back', () => {
  const dialog = (ask: string) => {
    const turn = mount(() =>
      ThreadTurn({
        view: buildTranscript([sessionTurn()], []).turns[0]!,
        folders: [],
        status: { kind: 'ended', tool: null, since: null },
        fresh: new Set(),
        request: () => null,
        listed: listed(),
      }),
    );
    const actions = body(turn.value, 'TurnActions');
    button(actions.value, ask).props.onClick();
    actions.render();
    return body(actions.value, 'RollbackDialog');
  };
  const scopes = (h: HookHost<any>) =>
    find(h.value, (n) => typeof n.props.onValueChange === 'function');
  const choose = (h: HookHost<any>, scope: string) => {
    scopes(h).props.onValueChange(scope);
    h.render();
  };
  const confirm = (h: HookHost<any>) =>
    find(h.value, (n) => n.type === 'button' && n.props.className === 'btn dng');

  it('sends the chosen scope', async () => {
    for (const scope of ['both', 'files', 'conversation']) {
      const h = dialog(zh('sessions.thread.rollback'));
      choose(h, scope);
      confirm(h).props.onClick();
      await h.flush();
    }
    expect(commands.map((c) => c.input)).toEqual([
      { session_id: 'session-a', turn_id: 'turn-a', scope: 'both' },
      { session_id: 'session-a', turn_id: 'turn-a', scope: 'files' },
      { session_id: 'session-a', turn_id: 'turn-a', scope: 'conversation' },
    ]);
  });
});

describe('the checkpoint rollback of the session header', () => {
  it('offers no choice and restores the files only, as its words say', async () => {
    const h = mount(() =>
      RollbackDialog({
        open: true,
        rewrite: false,
        copy: { title: 'Back to the checkpoint', body: 'The conversation stays as it is.' },
        sessionId: 'session-a',
        turnId: 'turn-a',
        input: '',
        attachments: [],
        skills: [],
        onClose() {},
      }),
    );
    expect(nodes(h.value).some((n) => typeof n.props.onValueChange === 'function')).toBe(false);
    find(h.value, (n) => n.type === 'button' && n.props.className === 'btn dng').props.onClick();
    await h.flush();
    expect(commands.map((c) => c.input)).toEqual([
      { session_id: 'session-a', turn_id: 'turn-a', scope: 'files' },
    ]);
  });
});

describe('a fork from before one step of a turn', () => {
  const items = (forkSteps: boolean) =>
    mount(() =>
      Items({
        items: buildTranscript([sessionTurn()], [toolStarted] as any).turns[0]!.items,
        verbose: false,
        ended: true,
        folders: [],
        sessionId: 'session-a',
        forkSteps,
      }),
    );

  it("forks before the call's span with the message written in the dialog", async () => {
    const call = body(items(true).value, 'ToolCall');
    button(call.value, zh('sessions.thread.forkStep')).props.onClick();
    call.render();
    expect(named(call.value, 'ForkDialog').props.open).toBe(true);
    const dialog = body(call.value, 'ForkDialog');
    find(dialog.value, (n) => n.type === 'textarea').props.onChange({
      target: { value: 'Run the tests with the old key' },
    });
    dialog.render();
    find(
      dialog.value,
      (n) => n.type === 'button' && text(n) === zh('sessions.thread.forkConfirm'),
    ).props.onClick();
    await dialog.flush();
    expect(commands).toMatchObject([
      {
        type: 'session.fork',
        input: {
          session_id: 'session-a',
          before_span_id: 'call-a',
          input: 'Run the tests with the old key',
        },
        expected_revision: null,
      },
    ]);
    expect((commands[0]!.input as Record<string, unknown>).before_turn_id).toBeUndefined();
  });
});
