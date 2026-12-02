import { expect, it } from 'vitest';
import { inputSchemas, userConfigSchema } from '@pantheon/protocol';

const schemas: Record<string, { safeParse(value: unknown): { success: boolean } }> = inputSchemas;

it('accepts the git init switch, a runtime binary and the Claude artifacts switch in the user config, and turns off an ACP runtime, and refuses an unknown setting of a runtime', () => {
  expect(
    userConfigSchema.safeParse({
      version: 1,
      auto_git_init: true,
      runtimes: { claude: { binary: '/opt/claude/bin/claude', args: ['--verbose'] } },
    }).success,
  ).toBe(true);
  expect(
    userConfigSchema.safeParse({ version: 1, runtimes: { claude: { artifacts: false } } }).success,
  ).toBe(true);
  expect(
    schemas['runtime.config.set']!.safeParse({ runtime: 'claude', artifacts: false }).success,
  ).toBe(true);
  expect(
    userConfigSchema.safeParse({ version: 1, runtimes: { grok: { enabled: false } } }).success,
  ).toBe(true);
  expect(
    userConfigSchema.safeParse({
      version: 1,
      runtimes: { grok: { binary: '/opt/grok', model: 'x' } },
    }).success,
  ).toBe(false);
});
