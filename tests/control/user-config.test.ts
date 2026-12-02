import { afterEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { BackendProfile } from '@pantheon/protocol';
import {
  backendKey,
  readUserConfig,
  writeUserConfig,
} from '../../packages/control/src/user-config.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function directory(config?: string): string {
  const cache = path.resolve('node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const root = mkdtempSync(path.join(cache, 'user-config-'));
  roots.push(root);
  if (config !== undefined) writeFileSync(path.join(root, 'config.json'), config);
  return root;
}
const deepseek: BackendProfile = {
  id: 'deepseek',
  protocol: 'anthropic',
  base_url: 'https://api.deepseek.com/anthropic',
  key: { env: 'DEEPSEEK_API_KEY' },
  models: ['deepseek-v4'],
};
const relay: BackendProfile = {
  id: 'office-relay',
  protocol: 'openai-responses',
  base_url: 'https://relay.example.invalid/v1',
  key: { keychain: 'pantheon-office-relay' },
};

it('rejects unreadable JSON, repeated backend ids and unknown protocols', () => {
  const invalid = expect.objectContaining({
    code: 'invalid_user_config',
    message: expect.stringContaining('config.json'),
  });
  expect(() => readUserConfig(directory('{ "version": 1,'))).toThrow(invalid);
  expect(() =>
    readUserConfig(directory(JSON.stringify({ version: 1, backends: [deepseek, deepseek] }))),
  ).toThrow(invalid);
  expect(() =>
    readUserConfig(
      directory(JSON.stringify({ version: 1, backends: [{ ...deepseek, protocol: 'bedrock' }] })),
    ),
  ).toThrow(invalid);
});

it('reads a valid configuration as written', () => {
  const config = {
    version: 1,
    backends: [deepseek, relay],
    model_families: { 'deepseek-': 'claude' },
  };
  expect(readUserConfig(directory(JSON.stringify(config)))).toEqual(config);
});

it('reads a backend key from the environment or the keychain without echoing secrets', () => {
  const unused = () => {
    throw new Error('keychain not expected');
  };
  expect(backendKey(deepseek, { DEEPSEEK_API_KEY: 'sk-environment' }, unused)).toBe(
    'sk-environment',
  );
  expect(() => backendKey(deepseek, {}, unused)).toThrow(
    expect.objectContaining({
      code: 'backend_key_missing',
      message: expect.stringContaining('DEEPSEEK_API_KEY'),
    }),
  );
  const services: string[] = [];
  expect(
    backendKey(relay, {}, (service) => {
      services.push(service);
      return 'sk-keychain';
    }),
  ).toBe('sk-keychain');
  expect(services).toEqual(['pantheon-office-relay']);
  let failure: unknown;
  try {
    backendKey(relay, { RELAY_KEY: 'sk-unrelated' }, () => {
      throw new Error('security: item sk-leaked not found');
    });
  } catch (error) {
    failure = error;
  }
  expect(failure).toMatchObject({
    code: 'backend_key_missing',
    message: expect.stringContaining('pantheon-office-relay'),
  });
  expect((failure as Error).message).not.toContain('sk-');
  expect(() => backendKey(relay, {}, () => '')).toThrow(
    expect.objectContaining({ code: 'backend_key_missing' }),
  );
});

it('accepts the labels, resources and session limit this machine no longer reads', () => {
  const dir = directory(JSON.stringify({ version: 1 }));
  const local_device = { labels: ['display'], resources: { display: 1 }, max_sessions: 0 };
  writeUserConfig(dir, { local_device });
  expect(readUserConfig(dir).local_device).toEqual(local_device);
});
