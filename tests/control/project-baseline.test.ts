import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { FixtureAdapter } from '@pantheon/adapters';
import { pantheonConfigSchema } from '@pantheon/protocol';
import type {
  Principal,
  Project,
  ProjectBrief,
  ProjectBaseline,
  Session,
  SessionTurn,
} from '@pantheon/domain';
import type { ControlContext } from '../../packages/control/src/context.js';
import { tickProjectBaselines } from '../../packages/control/src/baseline.js';
import { fixture, user } from '../helpers.js';

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Baseline fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Baseline fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};
const overrides = {
  disabled_mcp_servers: ['tracker'],
  disabled_plugins: [],
  disabled_skills: ['deploy'],
  disable_apps: false,
  disable_hooks: true,
};

const checklist = '# Plan\n\n## Importer\n- [x] Parse CSV\n- [ ] Parse JSON\n- [ ] Write docs\n';

const gitIn = (root: string, ...args: string[]) =>
  execFileSync(
    'git',
    ['-C', root, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args],
    { env: gitEnv },
  )
    .toString()
    .trim();

async function setup({
  userConfig,
  ...options
}: { managedWorkspaces?: boolean; userConfig?: boolean } = {}) {
  let now = 1800000000000;
  const userConfigDir = userConfig
    ? mkdtempSync(path.join(os.tmpdir(), 'pantheon-baseline-config-'))
    : undefined;
  const f = await fixture({
    now: () => now,
    ...options,
    ...(userConfigDir && { controlOptions: { userConfigDir } }),
  });
  const ctx = (f.control as unknown as { ctx: ControlContext }).ctx;
  f.control.adapters.clear();
  const adapters = ['claude', 'codex'].map((runtime) => {
    const adapter = new FixtureAdapter(100);
    adapter.name = runtime;
    f.control.adapters.set(runtime, adapter);
    return adapter;
  });
  const git = (...args: string[]) => gitIn(f.projectRoot, ...args);
  const populate = () => {
    writeFileSync(path.join(f.projectRoot, 'README.md'), '# Fixture library\n\nShip it.\n');
    writeFileSync(
      path.join(f.projectRoot, 'package.json'),
      JSON.stringify({ scripts: { build: 'tsc' } }),
    );
    mkdirSync(path.join(f.projectRoot, 'src'));
    writeFileSync(path.join(f.projectRoot, 'src/index.ts'), 'export {};\n');
    writeFileSync(path.join(f.projectRoot, 'TODO.md'), checklist);
    git('init', '--quiet');
    git('add', '.');
    git('commit', '--quiet', '-m', 'Initial library source');
    return git('rev-parse', 'HEAD');
  };
  const startBaseline = () =>
    f.call<Promise<ProjectBaseline>>('project.baseline.start', { project_id: f.project.id });
  const current = (baseline: ProjectBaseline) =>
    f.store.must<ProjectBaseline>('project_baselines', baseline.id);
  const principal = (session: Session): Principal => ({
    id: `session:${session.id}`,
    role: 'planner',
    project_id: f.project.id,
    session_id: session.id,
    expires_at: f.store.now() + 60000,
  });
  const folder = () => ({
    root: f.project.roots[0]!,
    gate: [{ name: 'build', argv: ['pnpm', 'build'], sources: ['file:package.json'] }],
  });
  const as = (baseline: ProjectBaseline) =>
    principal(f.store.must<Session>('sessions', baseline.session_id!));
  const submit = (baseline: ProjectBaseline, folders: unknown[] = [folder()]) =>
    f.call<Promise<ProjectBaseline>>(
      'project.baseline.submit',
      { baseline_id: baseline.id, folders },
      null,
      as(baseline),
    );
  const handIn = async (started: ProjectBaseline | Promise<ProjectBaseline>) =>
    submit(await started);
  return {
    ...f,
    ctx,
    adapters,
    populate,
    startBaseline,
    current,
    principal,
    folder,
    as,
    submit,
    handIn,
    tick: () => f.store.transaction(() => tickProjectBaselines(ctx)),
    advanceTime: (milliseconds: number) => (now += milliseconds),
    close: async () => {
      await f.close();
      if (userConfigDir) rmSync(userConfigDir, { recursive: true, force: true });
    },
  };
}

/** A committed git folder next to the fixture project, named name. */
function repository(f: Awaited<ReturnType<typeof setup>>, name: string): string {
  const root = path.join(f.root, name);
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'README.md'), `# ${name}\n`);
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: {} }));
  writeFileSync(path.join(root, 'src/index.ts'), 'export {};\n');
  gitIn(root, 'init', '--quiet');
  gitIn(root, 'add', '.');
  gitIn(root, 'commit', '--quiet', '-m', `Initial ${name} source`);
  return realpathSync(root);
}

it('records an empty project without opening a session', async () => {
  const f = await setup();
  try {
    expect(f.control.projectBaselineRead(user, f.project.id)).toBeNull();
    const baseline = await f.startBaseline();
    expect(baseline).toMatchObject({ project_id: f.project.id, state: 'empty', dropped: 0 });
    expect(baseline.session_id).toBeUndefined();
    expect(f.store.list<Session>('sessions').filter((session) => session.baseline)).toHaveLength(0);
    expect(f.control.projectBaselineRead(user, f.project.id)).toEqual(baseline);
  } finally {
    await f.close();
  }
});

it('opens one read-only baseline session with only the submit tool', async () => {
  const f = await setup();
  try {
    f.populate();
    const baseline = await f.startBaseline();
    expect(baseline).toMatchObject({ state: 'running', runtime: 'claude', dropped: 0 });
    const sessions = f.store.list<Session>('sessions').filter((session) => session.baseline);
    expect(sessions).toHaveLength(1);
    const session = sessions[0]!;
    expect(session).toMatchObject({
      id: baseline.session_id,
      baseline: { baseline_id: baseline.id },
    });
    const turns = f.store
      .list<SessionTurn>('session_turns')
      .filter((turn) => turn.session_id === session.id);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ state: 'queued', delivery: 'pending' });
    expect(f.control.sessionPrincipal(f.principal(session))).toMatchObject({
      allowed_tool_names: ['project.baseline.submit'],
      baseline_id: baseline.id,
    });
  } finally {
    await f.close();
  }
});

it('writes only the confirmed gate into a new project configuration and lets the user search again', async () => {
  const f = await setup();
  try {
    f.populate();
    const configDir = path.join(f.projectRoot, '.pantheon');
    const root = f.project.roots[0]!;
    const baseline = await f.handIn(f.startBaseline());
    const gate = [{ name: 'build', argv: ['pnpm', 'build'] }];
    const confirm = (principal?: Principal) =>
      f.call<Promise<ProjectBaseline>>(
        'project.baseline.confirm',
        { baseline_id: baseline.id, gates: [{ root, commands: gate }] },
        baseline.revision,
        principal,
      );
    await expect(async () => confirm(f.as(baseline))).rejects.toThrow(
      expect.objectContaining({ code: 'permission_denied' }),
    );
    const confirmed = await confirm();
    expect(confirmed.state).toBe('confirmed');
    expect(f.store.must<Project>('projects', f.project.id).gates).toEqual({ [root]: gate });
    expect(f.store.get<ProjectBrief>('project_briefs', f.project.id)).toBeUndefined();
    const text = readFileSync(path.join(configDir, 'config.json'), 'utf8');
    expect(text.endsWith('}\n')).toBe(true);
    expect(JSON.parse(text)).toEqual({ version: 1, gate });
    expect(readFileSync(path.join(configDir, '.gitignore'), 'utf8')).toBe('config.local.json\n');
    expect(readdirSync(configDir).sort()).toEqual(['.gitignore', 'config.json']);
    expect((await f.startBaseline()).state).toBe('running');
    await expect(async () => f.startBaseline()).rejects.toThrow(
      expect.objectContaining({ code: 'resource_busy' }),
    );
  } finally {
    await f.close();
  }
});

it('replaces only the gate of an existing project configuration on confirm', async () => {
  const f = await setup();
  try {
    f.populate();
    const configDir = path.join(f.projectRoot, '.pantheon');
    const brief = { goal: 'Keep the library small', goals: [], non_goals: [] };
    mkdirSync(configDir);
    writeFileSync(
      path.join(configDir, 'config.json'),
      JSON.stringify({
        version: 1,
        brief,
        gate: [{ name: 'old', argv: ['true'] }],
        extensions: { claude: overrides },
      }),
    );
    writeFileSync(path.join(configDir, '.gitignore'), 'config.local.json\nscratch\n');
    const baseline = await f.handIn(f.startBaseline());
    const gate = [{ name: 'build', argv: ['pnpm', 'build'] }];
    await f.call(
      'project.baseline.confirm',
      { baseline_id: baseline.id, gates: [{ root: f.project.roots[0]!, commands: gate }] },
      baseline.revision,
    );
    expect(
      pantheonConfigSchema.parse(
        JSON.parse(readFileSync(path.join(configDir, 'config.json'), 'utf8')),
      ),
    ).toEqual({ version: 1, brief, gate, extensions: { claude: overrides } });
    expect(readFileSync(path.join(configDir, '.gitignore'), 'utf8')).toBe(
      'config.local.json\nscratch\n',
    );
  } finally {
    await f.close();
  }
});

it.each<[string, (outside: string) => [string, string][]]>([
  ['the configuration folder', (outside) => [['.pantheon', outside]]],
  [
    'a dangling configuration file',
    (outside) => [['.pantheon/config.json', path.join(outside, 'planted.json')]],
  ],
  [
    'a dangling ignore file',
    (outside) => [['.pantheon/.gitignore', path.join(outside, 'planted-ignore')]],
  ],
])('refuses to confirm when %s is a symbolic link out of the project', async (_, links) => {
  const f = await setup();
  try {
    f.populate();
    const outside = path.join(path.dirname(f.projectRoot), 'outside');
    mkdirSync(outside);
    mkdirSync(path.join(f.projectRoot, '.pantheon'), { recursive: true });
    for (const [link, target] of links(outside)) {
      rmSync(path.join(f.projectRoot, link), { recursive: true, force: true });
      symlinkSync(target, path.join(f.projectRoot, link));
    }
    const baseline = await f.handIn(f.startBaseline());
    await expect(async () =>
      f.call(
        'project.baseline.confirm',
        {
          baseline_id: baseline.id,
          gates: [{ root: f.project.roots[0]!, commands: [{ name: 'build', argv: ['true'] }] }],
        },
        baseline.revision,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'config_path_symlink' }));
    expect(readdirSync(outside)).toEqual([]);
    expect(f.current(baseline).state).toBe('submitted');
  } finally {
    await f.close();
  }
});

it('puts back the configuration of earlier folders when a later folder refuses its write', async () => {
  const f = await setup();
  try {
    const api = repository(f, 'api'),
      web = repository(f, 'web');
    const existing = '{"version":1}\n';
    mkdirSync(path.join(api, '.pantheon'));
    writeFileSync(path.join(api, '.pantheon/config.json'), existing);
    const outside = path.join(f.root, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, path.join(web, '.pantheon'));
    await f.call(
      'project.environment.set',
      { project_id: f.project.id, name: f.project.name, roots: [api, web], env: {} },
      f.store.must<Project>('projects', f.project.id).revision,
    );
    const baseline = await f.startBaseline();
    const submitted = await f.submit(
      baseline,
      [api, web].map((root) => ({ root, gate: [] })),
    );
    const gate = [{ name: 'test', argv: ['pnpm', 'test'] }];
    await expect(async () =>
      f.call(
        'project.baseline.confirm',
        {
          baseline_id: submitted.id,
          gates: [
            { root: api, commands: gate },
            { root: web, commands: gate },
          ],
        },
        submitted.revision,
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'config_path_symlink' }));
    expect(readdirSync(path.join(api, '.pantheon'))).toEqual(['config.json']);
    expect(readFileSync(path.join(api, '.pantheon/config.json'), 'utf8')).toBe(existing);
    expect(readdirSync(outside)).toEqual([]);
    expect(f.current(baseline).state).toBe('submitted');
  } finally {
    await f.close();
  }
});

it('opens a project with the goal, gate and extensions from its configuration', async () => {
  const f = await setup();
  try {
    const root = path.join(f.root, 'configured');
    mkdirSync(path.join(root, '.pantheon'), { recursive: true });
    // Only a git folder's configured gate is imported.
    execFileSync('git', ['-C', root, 'init', '--quiet'], { env: gitEnv });
    const brief = { goal: 'Keep the service running', goals: ['Uptime'], non_goals: [] };
    const gate = [{ name: 'test', argv: ['pnpm', 'test'], timeout_ms: 60000 }];
    writeFileSync(
      path.join(root, '.pantheon/config.json'),
      JSON.stringify({ version: 1, brief, gate, extensions: { claude: overrides } }),
    );
    writeFileSync(
      path.join(root, '.pantheon/config.local.json'),
      JSON.stringify({ version: 1, budget: { max_sessions: 7 } }),
    );
    const project = await f.call<Project>('project.open', { name: 'configured', roots: [root] });
    expect(project).toMatchObject({
      gates: { [realpathSync(root)]: gate },
      extension_overrides: { claude: overrides },
    });
    expect(project).not.toHaveProperty('budget');
    expect(f.store.get<ProjectBrief>('project_briefs', project.id)).toMatchObject(brief);

    const invalid = path.join(f.root, 'future');
    mkdirSync(path.join(invalid, '.pantheon'), { recursive: true });
    writeFileSync(path.join(invalid, '.pantheon/config.json'), JSON.stringify({ version: 2 }));
    await expect(f.call('project.open', { name: 'future', roots: [invalid] })).rejects.toThrow(
      expect.objectContaining({
        code: 'invalid_project',
        message: expect.stringContaining(path.join('.pantheon', 'config.json')),
      }),
    );
    expect(existsSync(path.join(invalid, '.pantheon/.gitignore'))).toBe(false);
  } finally {
    await f.close();
  }
});

it('lets the local configuration override the committed one, or stand alone', async () => {
  const f = await setup();
  try {
    const gate = (name: string) => [{ name, argv: ['true'] }];
    const configured = (name: string, files: Record<string, unknown>) => {
      const root = path.join(f.root, name);
      mkdirSync(path.join(root, '.pantheon'), { recursive: true });
      execFileSync('git', ['-C', root, 'init', '--quiet'], { env: gitEnv });
      for (const [file, value] of Object.entries(files))
        writeFileSync(path.join(root, '.pantheon', file), JSON.stringify(value));
      return root;
    };
    const both = configured('both', {
      'config.json': { version: 1, gate: gate('committed') },
      'config.local.json': { gate: gate('local') },
    });
    expect((await f.call<Project>('project.open', { name: 'both', roots: [both] })).gates).toEqual({
      [realpathSync(both)]: gate('local'),
    });
    const local = configured('local', { 'config.local.json': { gate: gate('local') } });
    expect(
      (await f.call<Project>('project.open', { name: 'local', roots: [local] })).gates,
    ).toEqual({
      [realpathSync(local)]: gate('local'),
    });
    const invalid = configured('invalid', { 'config.local.json': { gate: 'true' } });
    await expect(f.call('project.open', { name: 'invalid', roots: [invalid] })).rejects.toThrow(
      expect.objectContaining({
        code: 'invalid_project',
        message: expect.stringContaining(path.join('.pantheon', 'config.local.json')),
      }),
    );
  } finally {
    await f.close();
  }
});
