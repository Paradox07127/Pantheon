import { sessionTools } from '@pantheon/protocol';
import { t } from '../i18n';
import { listText } from '../lib/list-text';
export interface ToolLabel {
  title: string;
  detail: string;
  prose?: true;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

function flat(value: string, max = 300): string {
  const line = value.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const TITLES: Record<string, string> = {
  get commandExecution() {
    return t({ id: 'data.toolCalls.title.commandExecution', defaultMessage: 'Command' });
  },
  get local_shell_call() {
    return t({ id: 'data.toolCalls.title.localShellCall', defaultMessage: 'Command' });
  },
  get fileChange() {
    return t({ id: 'data.toolCalls.title.fileChange', defaultMessage: 'Edit files' });
  },
  get webSearch() {
    return t({ id: 'data.toolCalls.title.webSearch', defaultMessage: 'Web search' });
  },
  get imageView() {
    return t({ id: 'data.toolCalls.title.imageView', defaultMessage: 'View image' });
  },
  get imageGeneration() {
    return t({ id: 'data.toolCalls.title.imageGeneration', defaultMessage: 'Generate image' });
  },
  get sleep() {
    return t({ id: 'data.toolCalls.title.sleep', defaultMessage: 'Wait' });
  },
  get collabAgentToolCall() {
    return t({
      id: 'data.toolCalls.title.collabAgentToolCall',
      defaultMessage: 'Collaborating agent',
    });
  },
  get dynamicToolCall() {
    return t({ id: 'data.toolCalls.title.dynamicToolCall', defaultMessage: 'Dynamic tool' });
  },
};

function relative(path: string, bases: readonly string[]): string {
  let best: string | null = null;
  for (const base of bases) {
    const root = base.replace(/\/+$/, '');
    if ((path === root || path.startsWith(`${root}/`)) && root.length > (best?.length ?? -1))
      best = root;
  }
  if (best === null) return path;
  return path === best ? '.' : path.slice(best.length + 1);
}

function command(value: unknown): string {
  if (typeof value === 'string') return flat(value);
  if (!Array.isArray(value) || !value.every((part) => typeof part === 'string')) return '';
  const argv = value as string[];
  if (argv.length === 3 && /^-l?c$/.test(argv[1]!)) return flat(argv[2]!);
  return flat(argv.join(' '));
}

function scalars(args: Record<string, unknown> | null, count = 2): string {
  const shown: string[] = [];
  for (const [key, value] of Object.entries(args ?? {})) {
    if (shown.length >= count) break;
    if (key === 'truncated') continue;
    if (typeof value === 'number' || typeof value === 'boolean') shown.push(`${key}=${value}`);
    else if (typeof value === 'string' && value.length <= 60) shown.push(`${key}=${flat(value)}`);
  }
  return listText(...shown);
}

function firstString(input: Record<string, unknown>): string {
  for (const value of Object.values(input)) {
    const s = text(value);
    if (s && s.length <= 200) return flat(s);
  }
  return '';
}

const changePaths = (changes: unknown): string[] =>
  Array.isArray(changes)
    ? changes.map((c) => text(record(c)?.path)).filter((p): p is string => p !== null)
    : Object.keys(record(changes) ?? {}).filter((key) => key !== 'truncated');

const PANTHEON_TOOLS: ReadonlySet<string> = new Set(
  Object.values(sessionTools).flatMap((tools) => Object.keys(tools)),
);

export function pantheonTool(name: string): string | null {
  const tool = name.startsWith('mcp__pantheon__')
    ? name.slice('mcp__pantheon__'.length)
    : name.startsWith('pantheon.')
      ? name.slice('pantheon.'.length)
      : name;
  return PANTHEON_TOOLS.has(tool) ? tool : null;
}

function callArgs(input: unknown): Record<string, unknown> {
  const outer = record(input) ?? {};
  return record(outer.arguments) ?? outer;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => text(v) !== null) : [];

export function receiptOf(output: unknown): Record<string, unknown> | null {
  try {
    return record(record(JSON.parse(outputText(output)))?.receipt);
  } catch {
    return null;
  }
}

export function orchestrationLabel(name: string, input: unknown): ToolLabel | null {
  const args = callArgs(input);
  switch (pantheonTool(name)) {
    case 'request_review':
      return {
        title: t({ id: 'data.toolCalls.action.requestReview', defaultMessage: 'Request review' }),
        detail: strings(args.runtimes).join(', '),
      };
    case 'spawn_session':
      return {
        title: t({ id: 'data.toolCalls.action.spawnSession', defaultMessage: 'Start a session' }),
        detail: text(args.runtime) ?? '',
      };
    case 'report_ready':
      return {
        title: t({ id: 'data.toolCalls.action.reportReady', defaultMessage: 'Report ready' }),
        detail: text(args.session_id) ?? '',
      };
    case 'read_state':
      return {
        title: t({ id: 'data.toolCalls.action.readState', defaultMessage: 'Read project state' }),
        detail: '',
      };
    default:
      return null;
  }
}

const REVIEW_STATE: Record<string, string> = {
  get running() {
    return t({ id: 'data.toolCalls.review.running', defaultMessage: 'Reviewing' });
  },
  get completed() {
    return t({ id: 'data.toolCalls.review.completed', defaultMessage: 'Reviewed' });
  },
  get failed() {
    return t({ id: 'data.toolCalls.review.failed', defaultMessage: 'Review failed' });
  },
};
const REFUSED = /^Refused [^:]+: (\S+)(?: — ([\s\S]+))?$/;

const firstSentence = (value: string): string =>
  flat(
    value
      .trim()
      .split('\n')[0]!
      .split(/(?<=[.。!?！？])\s/)[0]!,
    120,
  );

export function orchestrationResult(name: string, output: unknown, ok: boolean): string {
  if (!ok) {
    const said = outputText(output).trim();
    const refused = REFUSED.exec(said);
    if (refused)
      return t(
        { id: 'data.toolCalls.refused', defaultMessage: 'Refused: {reason}' },
        { reason: firstSentence(refused[2] ?? refused[1]!) },
      );
    return said
      ? firstSentence(said)
      : t({ id: 'data.toolCalls.failed', defaultMessage: 'Failed' });
  }
  const r = receiptOf(output);
  if (!r) return toolOutcome(output, ok);
  switch (pantheonTool(name)) {
    case 'request_review':
      return REVIEW_STATE[String(r.state)] ?? (r.review_id ? REVIEW_STATE.running! : '');
    case 'spawn_session': {
      const session = text(r.session_id);
      return session
        ? t({ id: 'data.toolCalls.spawned', defaultMessage: 'Started {session}' }, { session })
        : '';
    }
    case 'report_ready':
      return r.session_id
        ? t({ id: 'data.toolCalls.ready.gating', defaultMessage: 'Gates running' })
        : t({ id: 'data.toolCalls.ready.afterTurn', defaultMessage: 'Lands after this turn' });
    case 'read_state':
      return t(
        {
          id: 'data.toolCalls.state',
          defaultMessage:
            '{changes, plural, one {# change} other {# changes}}, {todo, plural, one {# waits for you} other {# wait for you}}',
        },
        {
          changes: Array.isArray(r.changes) ? r.changes.length : 0,
          todo: Array.isArray(r.todo) ? r.todo.length : 0,
        },
      );
    default:
      return '';
  }
}

interface OrchestrationEntry {
  name: string;
  code: string;
  prose?: true;
}

export function orchestrationDetail(
  name: string,
  input: unknown,
  output?: unknown,
): OrchestrationEntry[] | null {
  const tool = pantheonTool(name);
  const args = callArgs(input);
  const session = text(args.session_id);
  const sessionEntry = session
    ? [{ name: t({ id: 'data.toolCalls.sessionEntry', defaultMessage: 'Session' }), code: session }]
    : [];
  switch (tool) {
    case 'request_review':
      return [
        {
          name: t({ id: 'data.toolCalls.reviewEntry', defaultMessage: 'Review' }),
          code: strings(args.runtimes).join(', '),
        },
        ...sessionEntry,
      ];
    case 'report_ready':
      return sessionEntry;
    case 'spawn_session': {
      const runtime = text(args.runtime);
      const prompt = text(args.input);
      return [
        ...(runtime
          ? [
              {
                name: t({ id: 'data.toolCalls.runtimeEntry', defaultMessage: 'Runtime' }),
                code: runtime,
              },
            ]
          : []),
        ...(prompt
          ? [
              {
                name: t({ id: 'data.toolCalls.inputEntry', defaultMessage: 'Input' }),
                code: prompt,
                prose: true as const,
              },
            ]
          : []),
      ];
    }
    case 'read_state': {
      const r = output === undefined ? null : receiptOf(output);
      if (!r || !Array.isArray(r.changes) || !Array.isArray(r.todo)) return [];
      return [
        {
          name: t({ id: 'data.toolCalls.changesEntry', defaultMessage: 'Changes' }),
          code: String(r.changes.length),
        },
        {
          name: t({ id: 'data.toolCalls.todoEntry', defaultMessage: 'Waiting for you' }),
          code: String(r.todo.length),
        },
      ];
    }
    default:
      return null;
  }
}

export const COMMANDS = [
  'Bash',
  'commandExecution',
  'local_shell_call',
  'shell',
  'command',
  'exec_command',
  'bash',
];
export const EDITS = [
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
  'fileChange',
  'file_change',
  'apply_patch',
  'edit',
  'write',
];
const AGENTS = ['Task', 'Agent', 'collabAgentToolCall', 'subagent', 'subagent_fork'];
const WEB = ['WebFetch', 'WebSearch', 'webSearch', 'web_fetch', 'web_search'];
export const READS = ['Read', 'Glob', 'Grep', 'read', 'glob', 'grep'];

interface Kind {
  key: string;
  rank: number;
  touched: string[];
  text: (n: number) => string;
}

function kindOf(name: string, input: unknown, own: string): Kind {
  const i = record(input) ?? {};
  const single = (key: string, rank: number, label: (n: number) => string): Kind => ({
    key,
    rank,
    touched: [own],
    text: label,
  });
  if (COMMANDS.includes(name))
    return single('command', 0, (n) =>
      t(
        {
          id: 'data.toolCalls.group.commands',
          defaultMessage: '{count, plural, one {# command run} other {# commands run}}',
        },
        { count: n },
      ),
    );
  if (EDITS.includes(name)) {
    const paths =
      name === 'fileChange' || name === 'file_change'
        ? changePaths(i.changes)
        : [text(i.file_path ?? i.notebook_path)].filter((p): p is string => p !== null);
    return {
      key: 'edit',
      rank: 1,
      touched: paths.length ? paths : [own],
      text: (n) =>
        t(
          {
            id: 'data.toolCalls.group.edits',
            defaultMessage: '{count, plural, one {# file edited} other {# files edited}}',
          },
          { count: n },
        ),
    };
  }
  if (AGENTS.includes(name))
    return single('agent', 2, (n) =>
      t(
        {
          id: 'data.toolCalls.group.agents',
          defaultMessage:
            '{count, plural, one {# subagent dispatched} other {# subagents dispatched}}',
        },
        { count: n },
      ),
    );
  const tool = pantheonTool(name);
  if (tool === 'project_read' || tool === 'read_note')
    return single('project', 3, (n) =>
      t(
        {
          id: 'data.toolCalls.group.project',
          defaultMessage:
            '{count, plural, one {# read of the project} other {# reads of the project}}',
        },
        { count: n },
      ),
    );
  if (name.startsWith('mcp__')) {
    const server = name.split('__')[1]!;
    return single(`mcp:${server}`, 3, (n) =>
      t(
        {
          id: 'data.toolCalls.group.mcp',
          defaultMessage: '{count, plural, one {# {server} call} other {# {server} calls}}',
        },
        { server, count: n },
      ),
    );
  }
  if (WEB.includes(name))
    return single('web', 4, (n) =>
      t(
        {
          id: 'data.toolCalls.group.web',
          defaultMessage: '{count, plural, one {# web lookup} other {# web lookups}}',
        },
        { count: n },
      ),
    );
  if (READS.includes(name))
    return {
      key: 'read',
      rank: 5,
      touched: [((name === 'Read' || name === 'read') && text(i.file_path)) || own],
      text: (n) =>
        t(
          {
            id: 'data.toolCalls.group.reads',
            defaultMessage: '{count, plural, one {# file read} other {# files read}}',
          },
          { count: n },
        ),
    };
  return single('other', 6, () => '');
}

export function toolGroupLabel(calls: { name: string; input: unknown }[]): string {
  const kinds = new Map<string, Omit<Kind, 'touched'> & { calls: number; touched: Set<string> }>();
  calls.forEach((call, at) => {
    const kind = kindOf(call.name, call.input, `#${at}`);
    const seen = kinds.get(kind.key);
    if (seen) {
      seen.calls++;
      for (const t of kind.touched) seen.touched.add(t);
    } else kinds.set(kind.key, { ...kind, calls: 1, touched: new Set(kind.touched) });
  });
  const ranked = [...kinds.values()].sort((a, b) => a.rank - b.rank);
  const named = ranked.filter((k) => k.key !== 'other').slice(0, 2);
  if (!named.length)
    return t(
      {
        id: 'data.toolCalls.group.calls',
        defaultMessage: '{count, plural, one {# tool call} other {# tool calls}}',
      },
      { count: calls.length },
    );
  const rest = calls.length - named.reduce((n, k) => n + k.calls, 0);
  const shown = named.map((k) => k.text(k.touched.size));
  return listText(
    ...shown,
    rest > 0 &&
      t({ id: 'data.toolCalls.group.rest', defaultMessage: '{count} more' }, { count: rest }),
  );
}

export function subagentCall(
  name: string,
  input: unknown,
): { type: string | null; description: string; prompt: string } | null {
  const i = record(input) ?? {};
  if (name === 'Task' || name === 'Agent')
    return {
      type: text(i.subagent_type),
      description: flat(text(i.description) ?? ''),
      prompt: text(i.prompt) ?? '',
    };
  if (name === 'collabAgentToolCall' && /^spawn/i.test(text(i.tool) ?? ''))
    return { type: null, description: flat(text(i.prompt) ?? ''), prompt: text(i.prompt) ?? '' };
  return null;
}

function drawnKind(kind: unknown): string | null {
  switch (kind) {
    case 'kline':
      return t({ id: 'visual.kind.kline', defaultMessage: 'Candlestick chart' });
    case 'vega-lite':
      return t({ id: 'visual.kind.vegaLite', defaultMessage: 'Chart' });
    case 'mermaid':
      return t({ id: 'visual.kind.mermaid', defaultMessage: 'Mermaid diagram' });
    case 'graph':
      return t({ id: 'visual.kind.graph', defaultMessage: 'Graph' });
    default:
      return null;
  }
}

export function drawSource(name: string, input: unknown): string | null {
  return pantheonTool(name) === 'draw' ? text(callArgs(input).source) : null;
}

export function toolLabel(name: string, input: unknown, bases: readonly string[] = []): ToolLabel {
  const i = record(input) ?? {};
  const path = (value: unknown) => {
    const s = text(value);
    return s ? relative(s, bases) : '';
  };
  const title = TITLES[name] ?? name;
  if (pantheonTool(name) === 'draw') {
    const args = callArgs(input);
    const shown = flat(text(args.title) ?? '');
    if (args.kind === 'html')
      return {
        title: t({ id: 'visual.tool.writePage', defaultMessage: 'Write page' }),
        detail: shown,
        prose: true,
      };
    return {
      title: listText(t({ id: 'visual.tool.draw', defaultMessage: 'Draw' }), drawnKind(args.kind)),
      detail: shown,
      prose: true,
    };
  }
  if (name.startsWith('mcp__')) {
    const [, server, ...tool] = name.split('__');
    return { title: `${server}, ${tool.join('__')}`, detail: scalars(i) };
  }
  switch (name) {
    case 'Bash':
    case 'commandExecution':
    case 'local_shell_call':
    case 'shell':
      return { title, detail: command(i.command) };
    case 'Read':
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return { title, detail: path(i.file_path ?? i.notebook_path) };
    case 'imageView':
      return { title, detail: path(i.path) };
    case 'Glob':
      return { title, detail: listText(text(i.pattern), path(i.path)) };
    case 'Grep':
      return { title, detail: listText(text(i.pattern), path(i.path), text(i.glob)) };
    case 'WebFetch':
      return { title, detail: text(i.url) ?? '' };
    case 'WebSearch':
    case 'webSearch':
      return { title, detail: flat(text(i.query) ?? '') };
    case 'Task':
    case 'Agent':
      return {
        title: listText(name, text(i.subagent_type)),
        detail: flat(text(i.description) ?? ''),
      };
    case 'TodoWrite': {
      if (!Array.isArray(i.todos))
        return { title: t({ id: 'data.toolCalls.todos', defaultMessage: 'Tasks' }), detail: '' };
      const todos = i.todos.map((t) => record(t) ?? {});
      const done = todos.filter((t) => t.status === 'completed').length;
      const current = text(todos.find((t) => t.status === 'in_progress')?.content);
      return {
        title: t({ id: 'data.toolCalls.todos', defaultMessage: 'Tasks' }),
        detail: `${done}/${todos.length}${current ? ` ${flat(current)}` : ''}`,
      };
    }
    case 'fileChange':
      return {
        title,
        detail: changePaths(i.changes)
          .map((p) => relative(p, bases))
          .join(', '),
      };
    case 'dynamicToolCall':
      return {
        title: listText(text(i.namespace), text(i.tool)) || title,
        detail: scalars(record(i.arguments)),
      };
    case 'collabAgentToolCall':
      return { title, detail: listText(text(i.tool), flat(text(i.prompt) ?? '', 200)) };
  }
  const dot = name.indexOf('.');
  if (dot > 0) {
    return {
      title: listText(name.slice(0, dot), name.slice(dot + 1)),
      detail: scalars('arguments' in i ? record(i.arguments) : i),
    };
  }
  return {
    title: name || t({ id: 'data.toolCalls.unknownTool', defaultMessage: 'Unknown tool' }),
    detail: command(i.command) || firstString(i),
  };
}

function localFilePath(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.host === '' || parsed.host === 'localhost'
      ? decodeURIComponent(parsed.pathname)
      : null;
  } catch {
    return null;
  }
}

export function workspaceFile(path: string, bases: readonly string[]): string | null {
  const root = bases[0]?.replace(/\/+$/, '');
  if (!root) return null;
  const plain = /^file:/i.test(path) ? localFilePath(path) : path;
  if (plain === null) return null;
  const inside = plain.startsWith('/')
    ? plain.startsWith(`${root}/`)
      ? plain.slice(root.length + 1)
      : null
    : plain.replace(/^(\.\/)+/, '');
  return inside && !inside.split('/').includes('..') ? inside : null;
}

export function toolFiles(
  name: string,
  input: unknown,
  output: unknown,
  bases: readonly string[],
): string[] {
  const i = record(input) ?? {};
  const named =
    name === 'fileChange' || name === 'file_change'
      ? changePaths(i.changes)
      : name === 'imageView'
        ? [text(i.path)]
        : name === 'imageGeneration'
          ? [text(record(output)?.savedPath)]
          : EDITS.includes(name)
            ? [text(i.file_path ?? i.notebook_path)]
            : [];
  const files = named.flatMap((path) => (path ? [workspaceFile(path, bases)] : []));
  return [...new Set(files.filter((path) => path !== null))];
}

export const isImageFile = (path: string): boolean => /\.(png|jpe?g|gif|webp|svg)$/i.test(path);

function outputText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value))
    return value
      .map((part) => (typeof part === 'string' ? part : (text(record(part)?.text) ?? '')))
      .filter(Boolean)
      .join('\n');
  const r = record(value);
  if (!r) return '';
  for (const key of ['content', 'text', 'contentItems', 'result', 'error', 'output']) {
    const found = outputText(r[key]);
    if (found) return found;
  }
  return '';
}

export const toolOutputText = (output: unknown): string => outputText(output);

export function toolOutcome(output: unknown, ok: boolean): string {
  const exitCode = record(output)?.exitCode;
  const exit =
    typeof exitCode === 'number'
      ? t({ id: 'data.toolCalls.exitCode', defaultMessage: 'Exit code {code}' }, { code: exitCode })
      : null;
  const lines = outputText(output).replace(/\s+$/, '').split('\n');
  const first = flat(lines.find((line) => line.trim() !== '') ?? '', 120);
  if (!ok)
    return listText(t({ id: 'data.toolCalls.failed', defaultMessage: 'Failed' }), exit, first);
  if (receiptOf(output)) return '';
  return listText(
    exit,
    lines.length > 1
      ? t(
          {
            id: 'data.toolCalls.lineCount',
            defaultMessage: '{count, plural, one {# line} other {# lines}}',
          },
          { count: lines.length },
        )
      : first,
  );
}

export const isTruncated = (payload: unknown): boolean => record(payload)?.truncated === true;
