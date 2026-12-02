import { describe, expect, it } from 'vitest';
import { orchestrationResult, toolGroupLabel, toolLabel, toolOutcome } from '@/data/tool-calls';
import { zh } from './i18n-setup.js';

const tc = (key: string) => zh(`data.toolCalls.${key}`);

const bases = ['/repo/app'];

describe('tool call labels from Claude', () => {
  it.each([
    [
      'Bash',
      { command: 'git status\n  --short', description: 'Show status' },
      'Bash',
      'git status --short',
    ],
    ['Read', { file_path: '/repo/app/src/main.ts', offset: 10 }, 'Read', 'src/main.ts'],
    [
      'Edit',
      { file_path: '/elsewhere/x.ts', old_string: 'a', new_string: 'b' },
      'Edit',
      '/elsewhere/x.ts',
    ],
    ['Write', { file_path: '/repo/app/notes.md', content: 'hello' }, 'Write', 'notes.md'],
    ['Glob', { pattern: '**/*.ts', path: '/repo/app/src' }, 'Glob', '**/*.ts, src'],
    ['Grep', { pattern: 'TODO', path: '/repo/app', glob: '*.ts' }, 'Grep', 'TODO, ., *.ts'],
    ['WebFetch', { url: 'https://example.com/a' }, 'WebFetch', 'https://example.com/a'],
    ['WebSearch', { query: 'vitest each' }, 'WebSearch', 'vitest each'],
    [
      'Task',
      { description: 'Find callers', prompt: 'long prompt', subagent_type: 'Explore' },
      'Task, Explore',
      'Find callers',
    ],
    ['Agent', { description: 'Review diff', prompt: 'p' }, 'Agent', 'Review diff'],
  ])('labels %s', (name, input, title, detail) => {
    expect(toolLabel(name, input, bases)).toEqual({ title, detail });
  });
});

describe('tool call labels from Codex', () => {
  it.each([
    [
      'commandExecution',
      { command: 'pnpm test', cwd: '/repo/app' },
      tc('title.commandExecution'),
      'pnpm test',
    ],
    [
      'local_shell_call',
      { type: 'exec', command: ['bash', '-lc', 'ls -la'] },
      tc('title.localShellCall'),
      'ls -la',
    ],
    [
      'fileChange',
      { changes: [{ path: '/repo/app/a.ts', kind: 'update' }, { path: '/tmp/b.ts' }] },
      tc('title.fileChange'),
      'a.ts, /tmp/b.ts',
    ],
    ['webSearch', { query: 'zod strictObject' }, tc('title.webSearch'), 'zod strictObject'],
    ['imageView', { path: '/repo/app/shot.png' }, tc('title.imageView'), 'shot.png'],
    [
      'pantheon.project_read',
      { server: 'pantheon', tool: 'project_read', arguments: { project_id: 'p-1' } },
      'pantheon, project_read',
      'project_id=p-1',
    ],
    [
      'dynamicToolCall',
      { namespace: 'board', tool: 'lookup', arguments: { id: 'n-2' } },
      'board, lookup',
      'id=n-2',
    ],
    [
      'collabAgentToolCall',
      { tool: 'spawn', senderThreadId: 't', prompt: 'Check the\nlogs' },
      tc('title.collabAgentToolCall'),
      'spawn, Check the logs',
    ],
    ['functions.exec_command', { cmd: 'git diff' }, 'functions, exec_command', 'cmd=git diff'],
    ['shell', { command: ['bash', '-lc', 'cat README.md'] }, 'shell', 'cat README.md'],
  ])('labels %s', (name, input, title, detail) => {
    expect(toolLabel(name, input, bases)).toEqual({ title, detail });
  });
});

describe('tool group labels', () => {
  const c = (name: string, input: unknown = {}) => ({ name, input });

  it('names the two highest kinds and counts the other calls', () => {
    expect(
      toolGroupLabel([
        c('Read', { file_path: '/repo/x.ts' }),
        c('Edit', { file_path: '/repo/a.ts' }),
        c('Bash', { command: 'ls' }),
        c('Edit', { file_path: '/repo/a.ts' }),
        c('commandExecution', { command: 'pnpm test' }),
        c('Write', { file_path: '/repo/b.ts' }),
        c('local_shell_call', { command: ['ls'] }),
        c('fileChange', { changes: [{ path: '/repo/c.ts' }, { path: '/repo/a.ts' }] }),
        c('shell', { command: ['ls'] }),
        c('WebFetch', { url: 'https://example.com' }),
      ]),
    ).toBe('运行 4 条命令，改了 3 个文件，另 2 项');
  });
});

describe('tool results', () => {
  it('summarises a single line, a line count and an exit code', () => {
    expect(toolOutcome({ content: 'Found 3 files' }, true)).toBe('Found 3 files');
    expect(toolOutcome({ content: '1\n2\n3\n' }, true)).toBe('3 行');
    expect(toolOutcome({ text: 'ok\n', exitCode: 0, status: 'completed' }, true)).toBe(
      '退出码 0，ok',
    );
    expect(toolOutcome({ text: '' }, true)).toBe('');
  });

  it('marks a failure with its exit code and first line', () => {
    expect(toolOutcome({ text: '\nfatal: not a repo\nmore', exitCode: 128 }, false)).toBe(
      '失败，退出码 128，fatal: not a repo',
    );
    expect(toolOutcome({ result: null, error: 'server gone' }, false)).toBe('失败，server gone');
    expect(toolOutcome(undefined, false)).toBe(tc('failed'));
  });
});

const receipt = (value: unknown) => ({
  content: [{ type: 'text', text: JSON.stringify({ receipt: value }) }],
});

describe('orchestration results', () => {
  it('sums up the receipts of the conductor tools', () => {
    expect(
      orchestrationResult(
        'request_review',
        receipt({ review_id: 'r-1', runtimes: ['codex'] }),
        true,
      ),
    ).toBe(tc('review.running'));
    expect(orchestrationResult('spawn_session', receipt({ session_id: 's-9' }), true)).toBe(
      '已开 s-9',
    );
    expect(
      orchestrationResult(
        'report_ready',
        receipt({ session_id: 's-9', next: 'The gate runs now' }),
        true,
      ),
    ).toBe(tc('ready.gating'));
    expect(
      orchestrationResult('report_ready', receipt({ next: 'The gate and landing start' }), true),
    ).toBe(tc('ready.afterTurn'));
    expect(
      orchestrationResult('read_state', receipt({ changes: [{}, {}], todo: [{}] }), true),
    ).toBe('2 项改动，1 项等你处理');
  });
});
