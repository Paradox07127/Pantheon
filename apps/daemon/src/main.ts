import path from 'node:path';
import os from 'node:os';
import { parseArgs } from 'node:util';

process.setSourceMapsEnabled(true);
const { startDaemon } = await import('./index.js');
const { acpProfiles, claudeOneShot, FixtureAdapter, nativeRuntimes, withInstallFolders } =
  await import('@pantheon/adapters');
const { runtimeConfig } = await import('@pantheon/control');
const { resolveDataDirectory, resolveDesktopUserDataDirectory } =
  await import('@pantheon/protocol/paths');
const { createRuntimeAdapter } = await import('./runtime-registry.js');

const { values } = parseArgs({
  options: {
    'data-dir': { type: 'string' },
    port: { type: 'string' },
    'allow-fixture': { type: 'boolean' },
  },
});
process.env.PATH = withInstallFolders(process.env.PATH);
const directory = resolveDataDirectory(values['data-dir']);
const userConfigDir = path.join(os.homedir(), '.pantheon');
const formerWorkspaceRoot = path.join(path.dirname(directory), 'Pantheon Workspaces');
type RuntimeConfig = ReturnType<typeof runtimeConfig>;
const runtimes = [...nativeRuntimes, ...Object.keys(acpProfiles)];
const configs: Record<string, RuntimeConfig> = {};
try {
  for (const name of runtimes) configs[name] = runtimeConfig(userConfigDir, name);
} catch (error) {
  console.error('Starting the runtimes with their defaults:', (error as Error).message);
}
const adapters = (
  await Promise.all(
    runtimes.map(async (name) => {
      const config = configs[name] ?? {};
      try {
        return await createRuntimeAdapter(name, config);
      } catch (error) {
        console.error(
          'Starting the runtime without its configured arguments:',
          (error as Error).message,
        );
        return createRuntimeAdapter(name, { ...config, args: undefined });
      }
    }),
  )
).filter((adapter) => adapter !== undefined);
if (values['allow-fixture']) adapters.push(new FixtureAdapter());
const daemon = await startDaemon({
  directory,
  workspaceRoot: process.env.PANTHEON_DATA_DIR
    ? formerWorkspaceRoot
    : path.join(userConfigDir, 'worktrees'),
  formerWorkspaceRoots: [formerWorkspaceRoot],
  protectionPaths: {
    dataDir: directory,
    desktopUserDataDir: resolveDesktopUserDataDirectory(),
    backupDir: path.join(path.dirname(directory), 'Pantheon Backups'),
    home: os.homedir(),
    codexHome: path.join(os.homedir(), '.codex'),
  },
  adapters,
  createRuntimeAdapter,
  ...(values['allow-fixture']
    ? {}
    : {
        turnSummarizer: async (prompt: string, signal: AbortSignal) => ({
          ...(await claudeOneShot(
            prompt,
            'claude-haiku-5-5',
            signal,
            runtimeConfig(userConfigDir, 'claude').binary,
          )),
          model: 'claude-haiku-5-5',
        }),
      }),
  port: values.port ? Number(values.port) : 0,
  userConfigDir,
  mcpEntry: process.env.PANTHEON_MCP_ENTRY,
});
console.log(
  JSON.stringify({
    service: 'pantheon',
    url: daemon.url,
    directory,
    fixture: !!values['allow-fixture'],
  }),
);
daemon.control.on('diagnostic', (error) => console.error('Scheduler diagnostic:', String(error)));
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    void daemon.close().then(
      () => process.exit(0),
      (error) => {
        console.error(error);
        process.exit(1);
      },
    );
  });
