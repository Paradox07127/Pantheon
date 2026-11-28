import {
  AcpAdapter,
  acpProfiles,
  ClaudeAdapter,
  CodexAdapter,
  OpencodeAdapter,
  readVersion,
} from '@pantheon/adapters';
import type { HarnessAdapter } from '@pantheon/domain';
import type { UserConfig } from '@pantheon/protocol';

type RuntimeConfig = NonNullable<UserConfig['runtimes']>[string];

/** Builds a replacement without changing the registry or any existing sessions. */
export async function createRuntimeAdapter(
  name: string,
  config: RuntimeConfig,
): Promise<HarnessAdapter | undefined> {
  if (config.enabled === false) return undefined;
  const profile = acpProfiles[name];
  const binary = config.binary ?? profile?.binary ?? name;
  const version = await readVersion(binary).catch(() => 'unprobed');
  if (name === 'claude')
    return new ClaudeAdapter(binary, version, undefined, {
      args: config.args,
      artifacts: config.artifacts,
    });
  if (name === 'codex') return new CodexAdapter(binary, version, { args: config.args });
  if (name === 'opencode') return new OpencodeAdapter(binary, version, { args: config.args });
  return version === 'unprobed'
    ? undefined
    : new AcpAdapter({ name, profile: profile!, binary, args: config.args, version });
}
