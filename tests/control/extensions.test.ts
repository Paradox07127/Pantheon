import { afterEach, describe, expect, it, vi } from 'vitest';
import { FixtureAdapter } from '@pantheon/adapters';
import type { ExtensionInventory, ExtensionOverrides, Project, Session } from '@pantheon/domain';
import { command, inputSchemas, querySchemas } from '@pantheon/protocol';
import type { Store } from '@pantheon/store';
import { awaitWorkspaceReady, eventually, fixture, user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const empty: ExtensionOverrides = {
  disabled_mcp_servers: [],
  disabled_plugins: [],
  disabled_skills: [],
  disable_apps: false,
  disable_hooks: false,
};
const overrides: ExtensionOverrides = {
  disabled_mcp_servers: ['kept-server'],
  disabled_plugins: ['tracing@observability'],
  disabled_skills: ['/skills/kept/SKILL.md'],
  disable_apps: true,
  disable_hooks: true,
};
const inventory: ExtensionInventory = {
  runtime: 'fixture',
  mcp_servers: [{ name: 'kept-server', enabled: true }],
  plugins: [{ id: 'tracing@observability', enabled: true }],
  skills: [
    { id: '/skills/kept/SKILL.md', name: 'kept', path: '/skills/kept/SKILL.md', enabled: true },
  ],
  apps: true,
  connectors: [],
  hooks: [{ event: 'SessionStart', plugin: 'tracing@observability' }],
};
const inventoryAdapter = () =>
  Object.assign(new FixtureAdapter(), { inventory: vi.fn(async (_cwd: string) => inventory) });

describe('project extension overrides', () => {
  it('defines strict overrides and inventory inputs without accepting extension configuration', () => {
    const input = { project_id: 'project', runtime: 'codex', overrides };
    expect(inputSchemas['project.extensions.set'].parse(input)).toEqual(input);
    expect(
      inputSchemas['project.extensions.set'].safeParse({
        ...input,
        overrides: { ...overrides, env: { TOKEN: 'not-configuration' } },
      }).success,
    ).toBe(false);
    expect(
      querySchemas['extensions.inventory'].parse({ project_id: 'project', runtime: 'codex' }),
    ).toEqual({ project_id: 'project', runtime: 'codex' });
    expect(querySchemas['extensions.inventory'].safeParse({ project_id: 'project' }).success).toBe(
      false,
    );
  });

  it('stores and reads overrides per runtime, emits the change, and checks revision and user authority', async () => {
    const f = await fixture({ adapter: inventoryAdapter() });
    try {
      const input = { project_id: f.project.id, runtime: 'fixture', overrides };
      const sent = command(user.id, 'project.extensions.set', input, f.project.revision);
      const next = f.control.execute(user, sent) as Project;
      expect(next.revision).toBe(f.project.revision + 1);
      expect(next.extension_overrides).toEqual({ fixture: overrides });
      expect(f.control.execute(user, sent)).toEqual(next);
      expect(f.control.snapshot(user, f.project.id)).toMatchObject({ projects: [next] });
      expect(f.store.events(0).filter((event) => event.kind === 'project.extensions_set')).toEqual([
        expect.objectContaining({
          aggregate_id: next.id,
          aggregate_revision: next.revision,
          causation_id: sent.command_id,
          payload: { runtime: 'fixture', overrides },
        }),
      ]);
      expect(() => f.call('project.extensions.set', input, f.project.revision)).toThrow(
        expect.objectContaining({ code: 'revision_conflict' }),
      );
      expect(() => f.call('project.extensions.set', input)).toThrow(
        expect.objectContaining({ code: 'revision_conflict' }),
      );
      expect(() =>
        f.call('project.extensions.set', input, next.revision, { id: 'planner', role: 'planner' }),
      ).toThrow(expect.objectContaining({ code: 'permission_denied' }));
      const other = Object.assign(inventoryAdapter(), { name: 'other' });
      f.control.adapters.set(other.name, other);
      const both = f.call<Project>(
        'project.extensions.set',
        { ...input, runtime: 'other', overrides: empty },
        next.revision,
      );
      expect(both.extension_overrides).toEqual({ fixture: overrides, other: empty });
      expect(
        f.call<Project>('project.extensions.set', { ...input, overrides: empty }, both.revision)
          .extension_overrides,
      ).toEqual({ fixture: empty, other: empty });
    } finally {
      await f.close();
    }
  });

  it('checks project read access before fetching inventory with the project root', async () => {
    const adapter = inventoryAdapter(),
      f = await fixture({ adapter });
    try {
      await expect(
        f.control.extensionsInventory(
          { id: 'outsider', role: 'writer' },
          f.project.id,
          adapter.name,
        ),
      ).rejects.toMatchObject({ code: 'permission_denied' });
      expect(adapter.inventory).not.toHaveBeenCalled();
      await expect(
        f.control.extensionsInventory(user, f.project.id, adapter.name),
      ).resolves.toEqual(inventory);
      expect(adapter.inventory).toHaveBeenCalledExactlyOnceWith(f.project.roots[0]!);
    } finally {
      await f.close();
    }
  });

  it.each(['project', 'missing', 'legacy'] as const)(
    'passes the %s overrides to a worktree writer session',
    async (source) => {
      const f = await workbenchFixture();
      try {
        const adapter = Object.assign(f.adapter, { inventory: vi.fn(async () => inventory) });
        vi.spyOn(adapter, 'send').mockImplementation(async (_handle, turn) => ({
          turn_id: turn.turn_id,
          status: 'delivered',
        }));
        if (source === 'project')
          f.call(
            'project.extensions.set',
            { project_id: f.project.id, runtime: adapter.name, overrides },
            f.project.revision,
          );
        if (source === 'legacy') setLegacyExtensions(f.store, f.project);
        const session = await createSetupSession(f);
        await awaitWorkspaceReady(f.control, session.workspace_id!);
        await eventually(
          () => f.start.mock.calls.length > 0,
          () => f.control.tick(),
        );
        expect(f.start.mock.calls[0]![0].extensions).toEqual({
          mode: 'inherit',
          overrides: {
            ...(source === 'project' ? overrides : empty),
            disable_apps: true,
            enabled_user_mcp_servers: [],
            enabled_user_skills: [],
            enabled_user_connectors: [],
          },
        });
        expect(adapter.inventory).not.toHaveBeenCalled();
      } finally {
        await f.control.shutdown();
      }
    },
  );
});

// A project setup session is a managed worktree session: it gets only what the project opened.
function createSetupSession(f: Awaited<ReturnType<typeof workbenchFixture>>) {
  return f.call<Promise<Session>>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input: 'Rename the answer file and explain why',
    purpose: 'project_setup',
  });
}

function setLegacyExtensions(store: Store, project: Project) {
  store.update(
    'projects',
    {
      ...project,
      extensions: {
        fixture: {
          mcp_servers: ['legacy-server'],
          plugins: [],
          skills: [],
          apps: true,
          hooks: true,
        },
      },
    },
    project.revision,
  );
}
