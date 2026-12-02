import type { SessionTurn } from '@pantheon/domain';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { nodes, mount, unmountAll } from './web-hook-host.js';
const mock = vi.hoisted(() => ({ runCommand: vi.fn() }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/commands', () => ({ runCommand: mock.runCommand }));
import { Markdown } from '@/components/Markdown';
import type { DaemonEvent } from '@/data/sync';
import { buildTranscript } from '@/data/transcript';
import type { PendingPermission } from '@/screens/sessions/model';
import { PlanCard } from '@/screens/sessions/SessionsScreen';
import { zh } from './i18n-setup.js';

const turn: SessionTurn = {
  id: 'turn-1',
  revision: 1,
  project_id: 'project-a',
  session_id: 'session-main',
  input: 'Plan the change',
  kind: 'send',
  delivery: 'delivered',
  state: 'completed',
};
const event = (sequence: number, kind: string, payload: unknown): DaemonEvent => ({
  sequence,
  event_id: `event-${sequence}`,
  kind,
  aggregate_id: 'session-main',
  aggregate_revision: 1,
  project_id: 'project-a',
  causation_id: 'cause',
  created_at: 1_000 + sequence,
  payload,
});

afterEach(() => {
  unmountAll();
  mock.runCommand.mockReset();
});
const text = (node: ReactElement<any>): string =>
  nodes(node.props.children)
    .map((n) => (typeof n.props.children === 'string' ? n.props.children : ''))
    .join('') || (typeof node.props.children === 'string' ? node.props.children : '');
const button = (tree: unknown, label: string) =>
  nodes(tree as any).find((n) => n.type === 'button' && text(n) === label)!;

describe('reasoning in the transcript', () => {
  it('places reasoning events as their own items between the text and keeps the summary flag', () => {
    const view = buildTranscript(
      [turn],
      [
        event(1, 'agent.reasoning', { turn_id: 'turn-1', text: 'Read the config first.' }),
        event(2, 'agent.message.delta', { turn_id: 'turn-1', text: 'Looking.' }),
        event(3, 'agent.reasoning', { turn_id: 'turn-1', text: '**Plan**', summary: true }),
        event(4, 'agent.reasoning', { turn_id: 'turn-1', text: '' }),
        event(5, 'agent.message.delta', { turn_id: 'turn-1', text: 'Done.' }),
      ],
    ).turns[0]!;
    expect(view.items).toEqual([
      { kind: 'reasoning', text: 'Read the config first.', summary: false },
      { kind: 'text', text: 'Looking.' },
      { kind: 'reasoning', text: '**Plan**', summary: true },
      { kind: 'text', text: 'Done.' },
    ]);
    expect(view.text).toBe('Looking.Done.');
  });
});

describe('plan card', () => {
  const needs = { items: [], loading: false, error: null, reload: () => {} };
  const permission: PendingPermission = {
    id: 'approval-plan',
    tool: 'ExitPlanMode',
    revision: 3,
    request: 'request-plan',
  };
  const plan = '# Steps\n\n1. Edit the adapter';

  it('renders the plan as Markdown and approves it through the approval answer', async () => {
    mock.runCommand.mockResolvedValue({ ok: true, value: {} });
    const h = mount(() => PlanCard({ permission, needs, input: { plan } }));
    expect(nodes(h.value as any).find((n) => n.type === Markdown)!.props.text).toBe(plan);
    button(h.value, zh('sessions.card.approvePlan')).props.onClick();
    await h.flush();
    expect(mock.runCommand).toHaveBeenCalledWith(
      'approval.respond',
      { approval_id: 'approval-plan', decision: 'approve' },
      3,
    );
  });

  it('sends the plan back with the note through the denial reason to keep planning', async () => {
    mock.runCommand.mockResolvedValue({ ok: true, value: {} });
    const h = mount(() => PlanCard({ permission, needs, input: { plan } }));
    expect(nodes(h.value as any).some((n) => n.type === 'input')).toBe(false);
    button(h.value, zh('sessions.card.keepPlanning')).props.onClick();
    h.render();
    const input = nodes(h.value as any).find((n) => n.type === 'input')!;
    expect(input.props['aria-label']).toBe(zh('sessions.card.planFeedback'));
    input.props.onChange({ target: { value: '  Split the second step  ' } });
    h.render();
    button(h.value, zh('sessions.composer.send')).props.onClick();
    await h.flush();
    expect(mock.runCommand).toHaveBeenCalledWith(
      'approval.respond',
      { approval_id: 'approval-plan', decision: 'reject', reason: 'Split the second step' },
      3,
    );
  });
});
