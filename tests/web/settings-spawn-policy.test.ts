import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { WorkflowPolicy } from '@pantheon/domain';
import type { BridgeResult, RuntimeStatus } from '@pantheon/protocol';
import { type HookHost, find, mount, named, nodes, text, unmountAll } from './web-hook-host.js';
import './i18n-setup.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { useBoard } from '@/data/board';
import { t as format } from '@/i18n';
import { SpawnPolicy } from '@/screens/settings/SpawnPolicy';

type Command = { type: string; input: Record<string, unknown>; expected_revision: number | null };
type Project = Parameters<typeof SpawnPolicy>[0]['project'];
type Policy = WorkflowPolicy & { defaults: Partial<WorkflowPolicy> };

const status = (runtime: string): RuntimeStatus => ({
  runtime,
  installed: true,
  version: '1.0.0',
  min_version: null,
  version_ok: null,
  auth: { state: 'unknown' },
  checked_at: '2026-01-01T00:00:00.000Z',
  enabled: true,
});

// Each test reads its own project, so a save another test left in the page's store shows nowhere.
let made = 0;
let project: Project;

const bridge = {
  answers: {} as Record<string, unknown>,
  replies: [] as BridgeResult<unknown>[],
  commands: [] as Command[],
  async query(method: string): Promise<BridgeResult<unknown>> {
    return method in bridge.answers
      ? { ok: true, value: bridge.answers[method] }
      : { ok: false, error: { code: 'unknown_route', message: method } };
  },
  /** Applies a workflow.policy.set as the daemon does: null follows the global value. */
  async command(command: Command): Promise<BridgeResult<unknown>> {
    bridge.commands.push(command);
    const reply = bridge.replies.shift();
    if (reply) return reply;
    const current = bridge.answers['workflow.policy'] as Policy;
    const { project_id: _, ...patch } = command.input;
    const next: Record<string, unknown> = {
      ...current,
      revision: current.revision + 1,
      policy_version: current.policy_version + 1,
    };
    const own = new Set(current.overridden);
    for (const [key, value] of Object.entries(patch)) {
      next[key] = value ?? current.defaults[key as keyof WorkflowPolicy];
      if (value === null) own.delete(key as never);
      else own.add(key as never);
    }
    next.overridden = [...own];
    bridge.answers['workflow.policy'] = next;
    return { ok: true, value: next };
  },
};

const SETTINGS = [
  'gate_on_fail',
  'gate_runner',
  'max_spawned',
  'runtime_parallel',
  'task_size',
  'verify_timing',
  'kind_routes',
];
/** The project sets the fields of own itself and follows the global values for the rest. */
const policy = (
  own: Partial<WorkflowPolicy> = {},
  global: Partial<WorkflowPolicy> = {},
): Policy => {
  const defaults: Partial<WorkflowPolicy> = {
    gate_on_fail: 'stop',
    gate_runner: 'daemon',
    max_spawned: 4,
    ...global,
  };
  return {
    id: project.id,
    revision: 2,
    project_id: project.id,
    policy_version: 2,
    ...defaults,
    overridden: Object.keys(own).filter((key) => SETTINGS.includes(key)) as never,
    ...own,
    defaults,
  };
};

const spawn = (id: string, values?: Record<string, string | number>) =>
  format({ id: `settings.spawn.${id}`, defaultMessage: '' }, values);
const LIMIT = spawn('limit');

async function page() {
  const h = mount(() => SpawnPolicy({ project }));
  await settle(h);
  return h;
}
/** The page draws again once a save lands, as its store's subscribers would. */
async function settle(h: HookHost<any>) {
  for (let i = 0; i < 3; i++) {
    await h.flush();
    h.render();
  }
  await h.flush();
}
const tree = (h: HookHost<any>) => h.value as ReactNode;
const labelled = (t: ReactNode, label: string) => find(t, (n) => n.props['aria-label'] === label);
const section = (h: HookHost<any>, title: string) => find(tree(h), (n) => n.props.title === title);
const input = (within: () => ReactNode, label: string) => () =>
  find(within(), (n) => n.type === 'input' && n.props['aria-label'] === label);
const button = (within: ReactNode, label: string) =>
  find(within, (n) => n.type === 'button' && (n.props['aria-label'] ?? text(n)) === label);
const route = (h: HookHost<any>, n: number) => labelled(tree(h), spawn('route', { n }));
const menuIn = (within: ReactNode, label: string) => named(labelled(within, label), 'ModelMenu');
const alerts = (within: ReactNode) =>
  nodes(within)
    .filter((n) => n.props.role === 'alert')
    .map(text);
const sent = () => bridge.commands.map((c) => c.input);
async function type(h: HookHost<any>, field: () => ReactElement<any>, value: string) {
  field().props.onChange({ target: { value } });
  await h.flush();
  field().props.onBlur();
  await settle(h);
}
async function choose(h: HookHost<any>, menu: () => ReactElement<any>, choice: object) {
  menu().props.onChange({ backend: null, model: null, effort: null, ...choice });
  await settle(h);
}

beforeEach(() => {
  project = { id: `project-${++made}`, revision: 4, name: 'Alpha app', roots: ['/work/alpha'] };
  bridge.answers = {
    'workflow.policy': policy(),
    'runtime.status': [status('claude'), status('codex')],
  };
  bridge.replies = [];
  bridge.commands = [];
  vi.stubGlobal('window', {
    pantheon: bridge,
    addEventListener() {},
    removeEventListener() {},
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
});

describe('how many sessions the main agent spawns', () => {
  it('shows the default limit as the placeholder and sends a limit typed in', async () => {
    const h = await page();
    const limit = input(() => tree(h), LIMIT);
    expect(limit().props.value).toBe('');
    expect(limit().props.placeholder).toBe('4');
    await type(h, limit, '6');
    expect(sent()).toEqual([{ project_id: project.id, max_spawned: 6 }]);
    expect(limit().props.value).toBe('6');
  });

  it('sends null for a limit cleared, so the project follows the default again', async () => {
    bridge.answers['workflow.policy'] = policy({ max_spawned: 6 });
    const h = await page();
    const limit = input(() => tree(h), LIMIT);
    expect(limit().props.value).toBe('6');
    await type(h, limit, '');
    expect(sent()).toEqual([{ project_id: project.id, max_spawned: null }]);
    expect(limit().props.value).toBe('');
  });

  it('shows a failed save in its group and the daemon value again', async () => {
    bridge.replies.push({ ok: false, error: { code: 'conflict', message: 'stale revision' } });
    const h = await page();
    const limit = input(() => tree(h), LIMIT);
    await type(h, limit, '7');
    expect(sent()).toEqual([{ project_id: project.id, max_spawned: 7 }]);
    expect(alerts(section(h, spawn('title'))).join('')).toContain('stale revision');
    expect(alerts(section(h, spawn('routes')))).toEqual([]);
    expect(limit().props.value).toBe('');
  });
});

describe('routes by kind', () => {
  const PREFERRED = spawn('preferred');

  it('sends a route added with a fallback', async () => {
    const h = await page();
    button(tree(h), spawn('addRoute')).props.onClick();
    await settle(h);
    expect(sent()).toEqual([]);
    await choose(h, () => menuIn(route(h, 1), PREFERRED), {
      runtime: 'codex',
      model: 'gpt-5',
      effort: 'high',
    });
    // A route without its kind waits.
    expect(sent()).toEqual([]);
    await type(
      h,
      input(() => route(h, 1), spawn('kind')),
      'backend',
    );
    button(route(h, 1), spawn('addFallback')).props.onClick();
    await settle(h);
    await choose(h, () => menuIn(route(h, 1), spawn('fallback', { n: 1 })), {
      runtime: 'claude',
      model: 'opus',
    });
    expect(sent().at(-1)).toEqual({
      project_id: project.id,
      kind_routes: [
        {
          kind: 'backend',
          runtime: 'codex',
          model: 'gpt-5',
          effort: 'high',
          fallbacks: [{ runtime: 'claude', model: 'opus' }],
        },
      ],
    });
  });
});
