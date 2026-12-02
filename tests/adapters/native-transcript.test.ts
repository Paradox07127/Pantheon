import { describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeReducer, createCodexReducer, probeMeta } from '@pantheon/adapters';
import type { TraceSpan } from '@pantheon/domain';

const mainLane = { native_id: 'a3dfdf53-2ff2-4483-b589-5d7eba2b9dab' };
const codexLane = { native_id: '01a19da1-4c93-7b13-96b4-2afba9c24ed0' };

const codexLine = (timestamp: string, payload: Record<string, unknown>, type = 'event_msg') =>
  JSON.stringify({ timestamp, type, payload });
const codexPrompt = (timestamp: string, ...texts: string[]) =>
  codexLine(
    timestamp,
    { type: 'message', role: 'user', content: texts.map((text) => ({ type: 'input_text', text })) },
    'response_item',
  );
const codexAt = (second: number) => `2026-11-02T10:00:${String(second).padStart(2, '0')}.000Z`;
const agentsText = '# AGENTS.md instructions for /repo\n\nKeep tests green.';
const environmentText = '<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>';
const codexAborted = [
  codexLine(codexAt(0), { type: 'task_started', turn_id: 'first' }),
  codexPrompt(
    codexAt(1),
    agentsText,
    environmentText,
    '\n  Rename the board check  \nand keep tests',
  ),
  codexLine(codexAt(2), { type: 'turn_aborted', turn_id: 'first', reason: 'interrupted' }),
  codexLine(codexAt(3), { type: 'task_started', turn_id: 'second' }),
  codexPrompt(codexAt(4), 'Second prompt'),
  codexLine(codexAt(5), { type: 'task_complete', turn_id: 'second' }),
  codexLine(codexAt(6), { type: 'token_count', info: null }),
];

const subagentMeta = {
  id: 'child',
  cwd: '/repo',
  source: { subagent: { thread_spawn: { parent_thread_id: 'parent', depth: 1 } } },
};
// Codex writes a spawned agent's rollout as the parent's history, an abort of the parent's
// running turn, then the agent's own turns.
const codexSubagent = [
  codexLine(codexAt(0), subagentMeta, 'session_meta'),
  codexLine(codexAt(0), { id: 'parent', cwd: '/repo' }, 'session_meta'),
  codexLine(codexAt(0), { type: 'task_started', turn_id: 'parent-turn' }),
  codexPrompt(codexAt(0), 'Review the change'),
  codexLine(
    codexAt(0),
    { type: 'custom_tool_call', call_id: 'parent-script', name: 'exec', input: 'pwd' },
    'response_item',
  ),
  codexLine(
    codexAt(0),
    { type: 'function_call', call_id: 'spawn-call', name: 'spawn_agent', arguments: '{}' },
    'response_item',
  ),
  codexLine(codexAt(0), { type: 'turn_aborted', turn_id: 'parent-turn', reason: 'interrupted' }),
  codexLine(codexAt(1), {
    type: 'task_started',
    turn_id: 'child-turn',
    turn_attribution: { turn_id: 'child-turn', parent_turn_id: 'parent-turn' },
  }),
  codexLine(codexAt(2), {
    type: 'item_completed',
    item: {
      type: 'CommandExecution',
      id: 'child-command',
      command: 'ls',
      duration: { secs: 0, nanos: 0 },
    },
  }),
];

const claudeUser = (content: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: 'user',
    timestamp: '2026-10-30T06:00:00.000Z',
    message: { role: 'user', content },
    ...extra,
  });
const customTitle = (title: string) =>
  JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: 'session' });
const claudePrompts = [
  claudeUser('<local-command-caveat>Caveat</local-command-caveat>', { isMeta: true }),
  claudeUser('Meta prompt', { isMeta: true }),
  claudeUser('Sidechain prompt', { isSidechain: true }),
  claudeUser([{ type: 'text', text: '<command-name>/clear</command-name>' }]),
  claudeUser([{ type: 'tool_result', tool_use_id: 'call', content: 'output' }]),
  claudeUser([{ type: 'image' }, { type: 'text', text: '\n  Fix the board check\nwith details' }]),
  claudeUser('Later prompt'),
];
const claudeTitled = [customTitle('First name'), ...claudePrompts, customTitle('Second name')];

const ofKind = (spans: TraceSpan[], ...kinds: TraceSpan['kind'][]): TraceSpan[] =>
  spans.filter((span) => kinds.includes(span.kind));

describe('Claude transcript reducer', () => {
  it('records the commit a Bash call printed', () => {
    const reducer = createClaudeReducer({ native_id: 'session' });
    const at = '2026-10-30T06:11:11.874Z';
    reducer.push(
      JSON.stringify({
        type: 'user',
        timestamp: at,
        turnPosition: { turnIndex: 1 },
        message: { content: 'commit it' },
      }),
    );
    reducer.push(
      JSON.stringify({
        type: 'assistant',
        timestamp: at,
        message: {
          content: [
            { type: 'tool_use', id: 'bash-call', name: 'Bash', input: {} },
            { type: 'tool_use', id: 'read-call', name: 'Read', input: { file_path: 'a.ts' } },
          ],
        },
      }),
    );
    reducer.push(
      JSON.stringify({
        type: 'user',
        timestamp: at,
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'bash-call',
              content: [{ type: 'text', text: 'hint\n[main (root-commit) 1a2b3c4] add a\n' }],
            },
            { type: 'tool_result', tool_use_id: 'read-call', content: '[main 1a2b3c4] a' },
          ],
        },
      }),
    );
    const spans = reducer.spans();
    expect(spans.find((span) => span.id === 'bash-call')?.commit).toEqual({
      sha: '1a2b3c4',
      via: 'bash_output',
    });
    const read = spans.find((span) => span.id === 'read-call');
    expect(read?.commit).toBeUndefined();
    expect(read?.files).toEqual(['a.ts']);
  });

  it('ends a turn at its own work, not at replayed history, queued prompts or compaction', () => {
    const reducer = createClaudeReducer({ native_id: 'session' });
    const row = (uuid: string, at: string, extra: Record<string, unknown>) =>
      JSON.stringify({ uuid, timestamp: `2026-11-01T${at}.000Z`, ...extra });
    const prompt = (uuid: string, at: string, turnIndex: number, extra = {}) =>
      row(uuid, at, {
        type: 'user',
        turnPosition: { turnIndex },
        message: { content: `prompt ${turnIndex}` },
        ...extra,
      });
    const reply = (uuid: string, at: string) =>
      row(uuid, at, { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } });
    for (const line of [
      prompt('p1', '10:00:00', 1),
      reply('a1', '10:01:00'),
      row('compact', '11:00:00', { type: 'system', subtype: 'compact_boundary' }),
      prompt('summary', '11:00:00', 1, { isCompactSummary: true }),
      row('queued', '15:00:00', { type: 'queue-operation' }),
      prompt('p2', '15:00:01', 2),
      reply('a2', '15:02:00'),
      // History replayed after a resume keeps the rows' own uuids and times.
      prompt('p1', '10:00:00', 1),
      reply('a1', '10:01:00'),
      prompt('p2', '15:00:01', 2),
      reply('a3', '15:03:00'),
    ])
      reducer.push(line);
    const turns = ofKind(reducer.spans(), 'turn').map(({ id, start, end }) => ({ id, start, end }));
    expect(turns).toEqual([
      {
        id: 'session:turn:1',
        start: Date.parse('2026-11-01T10:00:00.000Z'),
        end: Date.parse('2026-11-01T10:01:00.000Z'),
      },
      {
        id: 'session:turn:2',
        start: Date.parse('2026-11-01T15:00:01.000Z'),
        end: Date.parse('2026-11-01T15:03:00.000Z'),
      },
    ]);
  });

  it('titles a session with its latest custom title', () => {
    const reducer = createClaudeReducer({ native_id: 'session' });
    for (const line of claudeTitled) reducer.push(line);
    expect(reducer.title()).toBe('Second name');
  });
});

describe('Codex rollout reducer', () => {
  it('merges an execution step that carries its call id into that call', () => {
    const reducer = createCodexReducer({ native_id: 'rollout' });
    for (const line of [
      codexLine(codexAt(0), { type: 'task_started', turn_id: 'paginated' }),
      codexLine(
        codexAt(1),
        { type: 'function_call', call_id: 'shared', name: 'shell', arguments: '{"cmd":"sleep 1"}' },
        'response_item',
      ),
      codexLine(codexAt(3), {
        type: 'item_completed',
        item: {
          type: 'CommandExecution',
          id: 'shared',
          status: 'completed',
          exit_code: 2,
          duration: { secs: 1, nanos: 0 },
        },
      }),
    ])
      reducer.push(line);
    const shared = reducer.spans().filter((span) => span.id === 'shared');
    expect(shared).toHaveLength(1);
    expect(shared[0]).toMatchObject({
      parent: 'rollout:turn:1',
      name: 'shell',
      input_summary: 'sleep 1',
      start: Date.parse(codexAt(1)),
      end: Date.parse(codexAt(3)),
      status: 'error',
      exit_code: 2,
    });
  });

  it('ends an interrupted turn where it was aborted', () => {
    const reducer = createCodexReducer({ native_id: 'rollout' });
    for (const line of codexAborted) reducer.push(line);
    expect(
      ofKind(reducer.spans(), 'turn').map(({ start, end, status }) => ({ start, end, status })),
    ).toEqual([
      { start: Date.parse(codexAt(0)), end: Date.parse(codexAt(2)), status: 'ok' },
      { start: Date.parse(codexAt(3)), end: Date.parse(codexAt(5)), status: 'ok' },
    ]);
    expect(reducer.unknown()).toEqual({});
  });

  it('titles a session with the first line of its prompt after the injected context', () => {
    const reducer = createCodexReducer({ native_id: 'rollout' });
    for (const line of codexAborted) reducer.push(line);
    expect(reducer.title()).toBe('Rename the board check');
    const long = createCodexReducer({ native_id: 'rollout' });
    long.push(codexPrompt(codexAt(0), agentsText, environmentText));
    long.push(codexPrompt(codexAt(1), 'abcdefghij'.repeat(10)));
    expect(long.title()).toBe(`${'abcdefghij'.repeat(8).slice(0, 79)}…`);
    expect(long.title()).toHaveLength(80);
  });

  it('reads a spawned agent from its own turns, under the spawn call, without the inherited history', () => {
    const reducer = createCodexReducer({ native_id: 'child' });
    for (const line of codexSubagent) reducer.push(line);
    const spans = reducer.spans();
    expect(spans.map((span) => span.id)).toEqual(['child:turn:1', 'child-command']);
    expect(spans[0]).toMatchObject({ kind: 'turn', parent: 'spawn-call' });
    expect(reducer.title()).toBeUndefined();
  });
});

describe('reducer state', () => {
  const inline = [
    ['Claude titled', () => createClaudeReducer({ native_id: 'session' }), claudeTitled],
    ['Claude untitled', () => createClaudeReducer({ native_id: 'session' }), claudePrompts],
    ['Codex aborted', () => createCodexReducer({ native_id: 'rollout' }), codexAborted],
  ] as const;
  for (const [label, create, lines] of inline)
    it(`resumes the ${label} lines at every line with the same title and turns`, () => {
      const whole = create();
      for (const line of lines) whole.push(line);
      for (let cut = 1; cut < lines.length; cut += 1) {
        const first = create();
        for (const line of lines.slice(0, cut)) first.push(line);
        const second = create();
        second.restore(JSON.parse(JSON.stringify(first.state())));
        for (const line of lines.slice(cut)) second.push(line);
        expect(second.spans()).toEqual(whole.spans());
        expect(second.title()).toEqual(whole.title());
      }
    });

  it('counts lines it cannot read instead of throwing', () => {
    for (const reducer of [createClaudeReducer(mainLane), createCodexReducer(codexLane)]) {
      expect(() => {
        reducer.push('not json');
        reducer.push('{"type":"brand_new_type"}');
      }).not.toThrow();
      expect(reducer.unknown()).toEqual({ invalid_json: 1, brand_new_type: 1 });
      expect(reducer.spans()).toEqual([]);
    }
  });
});

describe('probeMeta', () => {
  it('waits on a file that holds only half a line', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-transcript-'));
    const file = join(dir, 'half.jsonl');
    await writeFile(file, '{"type":"session_meta","payload":{"id":"01a1');
    expect(await probeMeta(file)).toBe('pending');
    await rm(dir, { recursive: true });
  });

  it('places a spawned Codex agent under the thread that spawned it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'native-transcript-'));
    const file = join(dir, 'child.jsonl');
    await writeFile(file, `${codexSubagent.join('\n')}\n`);
    expect(await probeMeta(file)).toEqual({
      runtime: 'codex',
      native_id: 'child',
      cwd: '/repo',
      parent_native_id: 'parent',
    });
    await rm(dir, { recursive: true });
  });
});
