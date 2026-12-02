import { afterAll, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeAdapter, CodexAdapter } from '@pantheon/adapters';
import { DomainError } from '@pantheon/domain';

const cache = path.join(process.cwd(), 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const root = mkdtempSync(path.join(cache, 'preflight-tests-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A runtime binary that prints a version and otherwise answers app-server requests. */
function fakeBinary(version: string, account: unknown = null) {
  const directory = mkdtempSync(path.join(root, 'binary-'));
  const argv = path.join(directory, 'argv.jsonl');
  writeFileSync(argv, '');
  const binary = path.join(directory, 'runtime.cjs');
  writeFileSync(
    binary,
    `#!${process.execPath}
const fs = require('node:fs');
if (process.argv.includes('--version')) {
  process.stdout.write(${JSON.stringify(version)} + '\\n');
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(argv)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const responses = ${JSON.stringify({
      initialize: {},
      'account/read': { account },
      'config/read': { config: { model_provider: 'openai' } },
      'model/list': { data: [], nextCursor: null },
      'thread/start': { thread: { id: 'new-thread' } },
    })};
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  if (request.id !== undefined)
    process.stdout.write(JSON.stringify({ id: request.id, result: responses[request.method] || {} }) + '\\n');
});
`,
  );
  chmodSync(binary, 0o755);
  return {
    binary,
    argv: () =>
      readFileSync(argv, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]),
  };
}

function fakeQuery(account: unknown, answer = true) {
  const streams: { close: ReturnType<typeof vi.fn> }[] = [];
  const query = vi.fn((_: { options: Record<string, unknown> }) => {
    const stream = {
      close: vi.fn(),
      initializationResult: vi.fn(() =>
        answer ? Promise.resolve({ account }) : new Promise(() => {}),
      ),
      supportedModels: vi.fn(async () => []),
      getSettings: vi.fn(async () => ({ applied: { model: null, effort: null } })),
    };
    streams.push(stream);
    return stream;
  });
  return { query, streams };
}

const claudeVersion = '2.1.312 (Claude Code)';
const email = 'person@example.invalid';

describe('Claude preflight', () => {
  it('reports the version, the subscription login and its email without sending a turn', async () => {
    const { binary } = fakeBinary(claudeVersion);
    const { query, streams } = fakeQuery({
      apiProvider: 'firstParty',
      subscriptionType: 'max',
      email,
    });
    const adapter = new ClaudeAdapter(binary, 'unprobed', query as never);
    expect(await adapter.preflight()).toEqual({
      installed: true,
      version: claudeVersion,
      min_version: '2.1.312',
      version_ok: true,
      auth: { state: 'ok', email, plan: 'max' },
    });
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]![0].options).toMatchObject({
      cwd: os.tmpdir(),
      pathToClaudeCodeExecutable: binary,
    });
    expect(streams[0]!.close).toHaveBeenCalledOnce();
    expect(adapter.report.version).toBe(claudeVersion);
  });

  it.each([
    ['--dangerously-skip-permissions'],
    ['--allow-dangerously-skip-permissions'],
    ['--permission-mode', 'bypassPermissions'],
    ['--settings=/tmp/settings.json'],
    ['--mcp-config', 'servers.json'],
    ['--allowed-tools', 'Bash'],
    ['--allowedTools', 'Bash'],
    ['--add-dir', '/'],
    ['positional'],
  ])('refuses %s', (...args) => {
    expect(() => new ClaudeAdapter('claude', 'unprobed', undefined, { args })).toThrow(
      expect.objectContaining({ code: 'invalid_user_config' }) as DomainError,
    );
  });
});

describe('Codex preflight', () => {
  it.each([
    [
      'a ChatGPT login',
      { type: 'chatgpt', planType: 'plus', email },
      { state: 'ok', email, plan: 'plus' },
    ],
    ['no login', null, { state: 'logged_out', reason: 'Unverified account channel' }],
    ['an API key', { type: 'apiKey' }, { state: 'unsupported_channel', reason: 'API key account' }],
  ])('reports %s', async (_, account, auth) => {
    const { binary } = fakeBinary('codex-cli 0.165.0', account);
    const adapter = new CodexAdapter(binary);
    expect(await adapter.preflight()).toEqual({
      installed: true,
      version: 'codex-cli 0.165.0',
      min_version: '0.165.0',
      version_ok: true,
      auth,
    });
    expect(adapter.report.version).toBe('codex-cli 0.165.0');
  });

  it.each([
    ['--dangerously-bypass-approvals-and-sandbox'],
    ['--full-auto'],
    ['--profile', 'yolo'],
    ['-p', 'yolo'],
    ['-s', 'danger-full-access'],
    ['--sandbox=workspace-write'],
    ['-a', 'never'],
    ['--ask-for-approval', 'never'],
    ['-c', 'sandbox_mode="danger-full-access"'],
    ['--config', 'sandbox_workspace_write.network_access=true'],
    ['--config=approval_policy="never"'],
    ['-c', 'approval_policy="never"'],
  ])('refuses %s', (...args) => {
    expect(() => new CodexAdapter('codex', 'unprobed', { args })).toThrow(
      expect.objectContaining({ code: 'invalid_user_config' }) as DomainError,
    );
  });
});
