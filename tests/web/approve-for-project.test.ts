import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { mount, nodes, text, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';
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

describe('allowing a request for the whole project', () => {
  it('answers with the project decision', async () => {
    mock.runCommand.mockResolvedValue({ ok: true, value: {} });
    const h = card(true);
    nodes(h.value as ReactElement)
      .find((n) => n.type === 'button' && text(n) === zh('sessions.card.allowProject'))!
      .props.onClick();
    await h.flush();
    expect(mock.runCommand.mock.calls).toEqual([
      ['approval.respond', { approval_id: 'approval-1', decision: 'approve_project' }, 4],
    ]);
  });
});
