import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { mount, nodes, text, unmountAll } from './web-hook-host.js';
import { zh, zhf } from './i18n-setup.js';
const mock = vi.hoisted(() => ({ runCommand: vi.fn() }));
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/data/commands', () => ({ runCommand: mock.runCommand }));
import type { NeedsYouItem } from '@pantheon/domain';
import type { PendingPermission } from '@/screens/sessions/model';
import { PermissionCard } from '@/screens/sessions/SessionsScreen';

const item = (supported: boolean | undefined): NeedsYouItem => ({
  source: { table: 'approvals', id: 'approval-1', revision: 4 },
  kind: 'permission',
  project_id: 'project-a',
  session_id: 'session-a',
  status: 'pending',
  created_at: Date.UTC(2026, 0, 2, 3, 39),
  reason: 'permission_requested',
  decision: 'permission',
  actions: [{ command: 'approval.respond', allowed: true }],
  binding: {
    action: 'Bash',
    input_summary: 'pnpm test',
    rule: 'Bash(pnpm test:*)',
    ...(supported === undefined ? {} : { project_rule_supported: supported }),
  },
});

afterEach(() => {
  unmountAll();
  mock.runCommand.mockReset();
});

function card(supported: boolean | undefined, extra: Partial<PendingPermission> = {}) {
  const permission: PendingPermission = {
    id: 'approval-1',
    tool: 'Bash',
    revision: 4,
    rule: 'Bash(pnpm test:*)',
    ...extra,
  };
  const needs = { items: [item(supported)], loading: false, error: null, reload: () => {} };
  return mount(() =>
    PermissionCard({ permission, needs, input: { command: 'pnpm test' }, folders: ['/repo'] }),
  );
}

const choice = (h: { value: unknown }, label: string) =>
  nodes(h.value as ReactElement).find(
    (n) => typeof n.props.onClick === 'function' && text(n) === label,
  )!;

describe('allowing a request for the whole project', () => {
  it('answers with the project decision', async () => {
    mock.runCommand.mockResolvedValue({ ok: true, value: {} });
    const h = card(true);
    choice(h, zh('sessions.card.allowProject')).props.onClick();
    await h.flush();
    expect(mock.runCommand.mock.calls).toEqual([
      ['approval.respond', { approval_id: 'approval-1', decision: 'approve_project' }, 4],
    ]);
  });
});

describe('the allow split button', () => {
  it('keeps allow once as the named main button and puts session and project in its menu', () => {
    const h = card(true);
    const all = nodes(h.value as ReactElement);
    const plain = all.filter((n) => n.type === 'button').map((n) => n.props['aria-label']);
    expect(plain).toEqual([
      `${zh('sessions.card.allowOnce')} Bash`,
      `${zh('sessions.card.deny')} Bash`,
    ]);
    const trigger = all.find(
      (n) => n.props['aria-label'] === zhf('sessions.card.allowMore', { tool: 'Bash' }),
    )!;
    expect(trigger).toBeDefined();
    const menu = all.filter((n) => typeof n.type === 'function' && n.type.name === 'MenuItem');
    expect(menu.map((n) => text(n))).toEqual([
      zh('sessions.card.allowSession'),
      zh('sessions.card.allowProject'),
    ]);
  });

  it.each([
    ['sessions.card.allowOnce', 'approve'],
    ['sessions.card.allowSession', 'approve_session'],
    ['sessions.card.allowProject', 'approve_project'],
  ])('answers %s with %s', async (id, decision) => {
    mock.runCommand.mockResolvedValue({ ok: true, value: {} });
    const h = card(true);
    choice(h, zh(id)).props.onClick();
    await h.flush();
    expect(mock.runCommand.mock.calls).toEqual([
      ['approval.respond', { approval_id: 'approval-1', decision }, 4],
    ]);
  });
});
