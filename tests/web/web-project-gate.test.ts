import { describe, expect, it } from 'vitest';
import { command, commandSchema, inputSchemas, USER_PRINCIPAL_ID } from '@pantheon/protocol';
import { checkGate, gateSetRequest, type GateCommand, type GateRow } from '@/screens/settings/gate';
import { splitArgv } from '@/lib/argv';

const saved: GateCommand[] = [
  { name: 'typecheck', argv: ['pnpm', 'exec', 'tsc', '-b'] },
  {
    name: 'unit tests',
    argv: ['pnpm', 'exec', 'vitest', 'run', 'tests/a b.test.ts'],
    timeout_ms: 300000,
  },
];

const row = (name: string, line: string, timeout = '', id = 0): GateRow => ({
  id,
  name,
  line,
  timeout,
  enabled: true,
  skippable: false,
});

describe('splitting a command line', () => {
  it.each([
    ['splits on any whitespace', '  pnpm\texec   tsc -b ', ['pnpm', 'exec', 'tsc', '-b']],
    [
      'keeps single-quoted text as written',
      `echo 'a  b' 'x\\"y' ''`,
      ['echo', 'a  b', 'x\\"y', ''],
    ],
    [
      'reads only \\" and \\\\ as escapes inside double quotes',
      String.raw`node -e "say \"hi\" \\ \n"`,
      ['node', '-e', String.raw`say "hi" \ \n`],
    ],
    [
      'takes the next character literally after a backslash outside quotes',
      String.raw`ls a\ b \'c\"`,
      ['ls', 'a b', `'c"`],
    ],
    ['joins quoted and bare parts of one word', `--name='a b'"c d"e`, ['--name=a bc de']],
    [
      'passes pipes, redirects, variables and globs on as plain arguments',
      'cat log | grep x > out $HOME *.ts && echo ~',
      ['cat', 'log', '|', 'grep', 'x', '>', 'out', '$HOME', '*.ts', '&&', 'echo', '~'],
    ],
  ])('%s', (_name, line, argv) => {
    expect(splitArgv(line)).toEqual({ ok: true, argv });
  });
});

describe('checking the draft', () => {
  it('can save once every row is valid and something changed', () => {
    const check = checkGate(saved, [
      row(' build ', 'pnpm build', ''),
      row('tests', `vitest run 'a b'`, '90'),
    ]);
    expect(check.status).toBe('ready');
    expect(check.rows.every((r) => r.errors.length === 0)).toBe(true);
    expect(check.commands).toEqual([
      { name: 'build', argv: ['pnpm', 'build'] },
      { name: 'tests', argv: ['vitest', 'run', 'a b'], timeout_ms: 90000 },
    ]);
  });
});

describe('the save command', () => {
  const project = { id: 'project-1', revision: 7, roots: ['/work/app', '/work/docs'] };

  it('sends the commands for the chosen folder in the shape the protocol takes', () => {
    const check = checkGate([], [row('build', 'pnpm build', '30')]);
    const request = gateSetRequest(project, '/work/docs', check.commands!);
    expect(request).toEqual({
      type: 'project.gate.set',
      input: {
        project_id: 'project-1',
        root: '/work/docs',
        commands: [{ name: 'build', argv: ['pnpm', 'build'], timeout_ms: 30000 }],
      },
      expected_revision: 7,
    });
    const sent = command(USER_PRINCIPAL_ID, request.type, request.input, request.expected_revision);
    expect(commandSchema.parse(sent)).toEqual(sent);
    expect(inputSchemas['project.gate.set'].parse(sent.input)).toEqual(request.input);
  });
});
