import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { BridgeResult, RuntimeStatus } from '@pantheon/protocol';
import {
  type HookHost,
  find,
  mount as host,
  named,
  nodes,
  text,
  unmountAll,
} from './web-hook-host.js';
import { zh } from './i18n-setup.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { useBoard } from '@/data/board';
import { t as format } from '@/i18n';
import { SessionDefaults } from '@/screens/settings/SessionDefaultsPage';

type Command = { type: string; input: Record<string, unknown>; expected_revision: number | null };

const project = { id: 'alpha', revision: 1, name: 'Alpha app', roots: ['/work/alpha'] };
const saved = {
  ...project,
  session_defaults: {
    runtime: 'claude',
    permission_mode: 'ask',
    model: 'claude-opus',
    effort: 'high',
  },
};
const kept = {
  ...project,
  session_defaults: {
    ...saved.session_defaults,
    reviewer: { runtime: 'claude', model: 'claude-opus' },
    fallbacks: { lead: { runtime: 'claude', model: 'claude-sonnet' } },
  },
};
const bridge = {
  answers: {} as Record<string, unknown>,
  commandAnswer: (): Promise<BridgeResult<unknown>> =>
    Promise.resolve({ ok: true, value: { revision: 2 } }),
  commands: [] as Command[],
  async query(method: string): Promise<BridgeResult<unknown>> {
    return method in bridge.answers
      ? { ok: true, value: bridge.answers[method] }
      : { ok: false, error: { code: 'unknown_route', message: method } };
  },
  async command(command: Command): Promise<BridgeResult<unknown>> {
    bridge.commands.push(command);
    return bridge.commandAnswer();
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
  checked_at: new Date().toISOString(),
  ...extra,
});
const model = (id: string) => ({
  id,
  label: id,
  efforts: ['low', 'high'],
  default_effort: 'low',
  default: false,
  permission_modes: [] as string[],
});

const roleModel = (role: string) =>
  format({ id: 'settings.defaults.roleModel', defaultMessage: '' }, { role });
const NEW_SESSIONS = zh('settings.defaults.newSessions');
const REVIEW = zh('settings.defaults.reviewer');
const REVIEWER_MODEL = roleModel(REVIEW);
const fallbackOf = (role: string) =>
  format({ id: 'settings.defaults.fallbackOf', defaultMessage: '' }, { role });
const PERMISSION = zh('settings.defaults.permissionMode');
async function mount<T>(body: () => T) {
  const h = host(body);
  await h.flush();
  return h;
}
const tree = (h: HookHost<any>) => h.value as ReactNode;
const menu = (h: HookHost<any>) => named(tree(h), 'ModelMenu');
const sections = (t: ReactNode) =>
  nodes(t).filter((n) => typeof n.type === 'function' && n.type.name === 'Section');
const section = (t: ReactNode, title: string) => sections(t).find((n) => n.props.title === title)!;
const rowNames = (t: ReactNode) =>
  nodes(t)
    .filter((n) => typeof n.type === 'function' && n.type.name === 'Row')
    .map((n) => n.props.label);
/** The accessible names of the controls and the names of the rows. */
const names = (t: ReactNode): string[] =>
  nodes(t).flatMap((n) => [n.props['aria-label'], n.props.label].filter(Boolean));
/** What the role chip labelled `label` draws: its menu, or the chip alone when it cannot be chosen. */
const open = (h: HookHost<any>, label: string) => {
  const chip = find(tree(h), (n) => n.props.label === label);
  return (chip.type as (props: unknown) => ReactElement<any>)(chip.props);
};
const choices = (menu: ReactNode) =>
  nodes(menu).filter((n) => typeof n.props.value === 'string' && !n.props.onChange);
const pick = (menu: ReactNode, label: string) =>
  find(menu, (n) => typeof n.props.onChange === 'function').props.onChange(
    choices(menu).find((n) => text(n) === label)!.props.value,
  );

beforeEach(() => {
  bridge.answers = {
    'runtime.status': [status('claude'), status('codex', { installed: false })],
    'runtime.models': [model('claude-opus'), model('claude-sonnet')],
  };
  bridge.commandAnswer = () => Promise.resolve({ ok: true, value: { revision: 2 } });
  bridge.commands = [];
  vi.stubGlobal('window', { pantheon: bridge });
  useBoard.setState({
    board: { cursor: 1, projects: [saved], sessions: [] },
    status: { state: 'live' },
  } as never);
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
  useBoard.setState({ board: null });
});

describe('default models page', () => {
  it('shows a new sessions section and an outside review section, each with its rows', async () => {
    const h = await mount(() => SessionDefaults({ project: kept as never }));
    expect(sections(tree(h)).map((n) => n.props.title)).toEqual([NEW_SESSIONS, REVIEW]);
    expect(rowNames(section(tree(h), NEW_SESSIONS))).toEqual([
      zh('settings.defaults.model'),
      PERMISSION,
      zh('settings.defaults.fallback'),
    ]);
    expect(rowNames(section(tree(h), REVIEW))).toEqual([
      zh('settings.defaults.model'),
      zh('settings.defaults.fallback'),
      zh('settings.defaults.sameModelForReviews'),
    ]);
    expect(names(tree(h))).toEqual(
      expect.arrayContaining([fallbackOf(NEW_SESSIONS), REVIEWER_MODEL, fallbackOf(REVIEW)]),
    );
  });

  it('saves a new lead model at once, with no save button', async () => {
    const h = await mount(() => SessionDefaults({ project: saved as never }));
    expect(
      nodes(tree(h)).some((n) => n.type === 'button' && text(n) === zh('settings.common.save')),
    ).toBe(false);
    menu(h).props.onChange({
      runtime: 'claude',
      backend: null,
      model: 'claude-sonnet',
      effort: 'low',
    });
    await h.flush();
    expect(bridge.commands).toEqual([
      expect.objectContaining({
        type: 'project.sessionDefaults.set',
        input: {
          project_id: 'alpha',
          runtime: 'claude',
          permission_mode: 'ask',
          model: 'claude-sonnet',
          effort: 'low',
        },
        expected_revision: 1,
      }),
    ]);
    expect(menu(h).props.value).toMatchObject({ model: 'claude-sonnet', effort: 'low' });
  });

  it('sends the chosen reviewer model and keeps the fallbacks already saved', async () => {
    const h = await mount(() => SessionDefaults({ project: kept as never }));
    pick(open(h, REVIEWER_MODEL), 'claude-sonnet');
    await h.flush();
    expect(bridge.commands.map((c) => c.input)).toEqual([
      {
        ...kept.session_defaults,
        project_id: 'alpha',
        reviewer: { runtime: 'claude', model: 'claude-sonnet' },
      },
    ]);
  });
});
