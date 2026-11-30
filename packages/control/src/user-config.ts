import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { replaceFile } from '@pantheon/protocol/paths';
import { DomainError, requireThat, type Project, type SessionDefaults } from '@pantheon/domain';
import {
  RETIRED_POLICY_SETTINGS,
  userConfigSchema,
  type BackendProfile,
  type BackendSummary,
  type ProjectSettingValues,
  type UserConfig,
} from '@pantheon/protocol';
import type { ControlContext } from './context.js';

const RUNTIME_FAMILIES: [RegExp, string][] = [
  [/^claude-/, 'claude'],
  [/^(gpt-|o\d)/, 'codex'],
  [/^deepseek-/, 'dsh'],
  [/^qwen/, 'qwen'],
  [/^kimi-/, 'kimi'],
  [/^muse-/, 'muse'],
];

export function readUserConfig(dir: string | undefined): UserConfig {
  const file = dir === undefined ? undefined : path.join(dir, 'config.json');
  if (file === undefined || !existsSync(file))
    return { version: 1, backends: [], model_families: {} };
  try {
    return userConfigSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    throw new DomainError('invalid_user_config', `Invalid ${file}: ${(error as Error).message}`);
  }
}

export function runtimeConfig(
  dir: string | undefined,
  runtime: string,
): { binary?: string; args?: string[]; enabled?: boolean; artifacts?: boolean } {
  return readUserConfig(dir).runtimes?.[runtime] ?? {};
}

export function autoGitInit(dir: string | undefined): boolean {
  return readUserConfig(dir).auto_git_init ?? true;
}

type ProjectDefaults = Omit<NonNullable<UserConfig['project_defaults']>, 'workflow_policy'> & {
  workflow_policy?: ProjectSettingValues['workflow_policy'];
};

export function projectDefaults(dir: string | undefined): ProjectDefaults {
  const { workflow_policy: stored, ...defaults } = readUserConfig(dir).project_defaults ?? {};
  if (!stored) return defaults;
  const workflow_policy = Object.fromEntries(
    Object.entries(stored)
      .filter(([key]) => !(RETIRED_POLICY_SETTINGS as readonly string[]).includes(key))
      .map(([key, value]) => [
        key,
        key === 'gate_on_fail' && value === 'handback' ? 'stop' : value,
      ]),
  );
  return { ...defaults, workflow_policy };
}

export function sessionDefaults(
  ctx: Pick<ControlContext, 'userConfigDir'>,
  project: Project,
): SessionDefaults | undefined {
  return project.session_defaults ?? projectDefaults(ctx.userConfigDir).session_defaults;
}

export function userConfigDirectory(ctx: Pick<ControlContext, 'userConfigDir'>): string {
  requireThat(
    ctx.userConfigDir !== undefined,
    'unsupported_capability',
    'This daemon has no user configuration directory',
  );
  return ctx.userConfigDir;
}

export function writeUserConfig(dir: string, patch: Partial<UserConfig>): void {
  const file = path.join(dir, 'config.json');
  let current: Record<string, unknown> = { version: 1 };
  try {
    if (existsSync(file)) current = JSON.parse(readFileSync(file, 'utf8')) as typeof current;
  } catch (error) {
    throw new DomainError('invalid_user_config', `Invalid ${file}: ${(error as Error).message}`);
  }
  const next = { ...current, ...patch };
  const checked = userConfigSchema.safeParse(next);
  if (!checked.success)
    throw new DomainError('invalid_user_config', `Invalid ${file}: ${checked.error.message}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  replaceFile(file, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
}

export function homeRuntime(model: string, families: Record<string, string>): string | undefined {
  const prefix = Object.keys(families)
    .filter((candidate) => model.startsWith(candidate))
    .sort((a, b) => b.length - a.length)[0];
  if (prefix !== undefined) return families[prefix];
  return RUNTIME_FAMILIES.find(([pattern]) => pattern.test(model))?.[1];
}

export function backendProfile(ctx: ControlContext, runtime: string, id: string): BackendProfile {
  const profile = readUserConfig(ctx.userConfigDir).backends.find((backend) => backend.id === id);
  requireThat(profile, 'invalid_input', `Unknown backend ${id}`);
  requireThat(
    ctx.adapters.get(runtime)?.backendProtocols?.includes(profile.protocol),
    'unsupported_capability',
    `Runtime ${runtime} cannot send to a ${profile.protocol} backend`,
  );
  return profile;
}

export function backendList(ctx: ControlContext): BackendSummary[] {
  return readUserConfig(ctx.userConfigDir).backends.map((profile) => ({
    id: profile.id,
    protocol: profile.protocol,
    base_url: profile.base_url,
    models: profile.models ?? [],
    runtimes: [...ctx.adapters]
      .filter(([, adapter]) => adapter.backendProtocols?.includes(profile.protocol))
      .map(([runtime]) => runtime),
    ...('env' in profile.key
      ? { key: { env: profile.key.env }, key_present: !!process.env[profile.key.env] }
      : { key: { keychain: profile.key.keychain } }),
  }));
}

export function backendKey(
  profile: BackendProfile,
  env: NodeJS.ProcessEnv = process.env,
  keychain: (service: string) => string = readKeychain,
): string {
  if ('env' in profile.key) {
    const value = env[profile.key.env];
    if (!value)
      throw new DomainError(
        'backend_key_missing',
        `Backend ${profile.id}: environment variable ${profile.key.env} is not set`,
      );
    return value;
  }
  const service = profile.key.keychain;
  let value = '';
  try {
    value = keychain(service);
  } catch {}
  if (!value)
    throw new DomainError(
      'backend_key_missing',
      process.platform === 'darwin'
        ? `Backend ${profile.id}: no keychain password for service ${service}`
        : `Backend ${profile.id}: keychain keys are read only on macOS; set key.env for service ${service}`,
    );
  return value;
}

function readKeychain(service: string): string {
  if (process.platform !== 'darwin') return '';
  return execFileSync('/usr/bin/security', ['find-generic-password', '-s', service, '-w'], {
    encoding: 'utf8',
  }).trim();
}
