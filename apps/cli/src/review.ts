import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Review, ReviewFinding } from '@pantheon/domain';
import {
  command,
  USER_PRINCIPAL_ID,
  type CommandType,
  type DeliveryView,
  type RuntimeStatus,
} from '@pantheon/protocol';
import { daemonRequest } from './mcp.js';

export interface Daemon {
  url: string;
  token: string;
  dataDir?: string;
}

export const reviewUsage =
  'review [--base REF] [RANGE] [--runtime NAME]... [--fallback NAME]... [--focus TEXT] [--paths A,B]';
const PART_BYTES = 150 * 1024;
const MAX_PARTS = 8;
const PART_PATHS = 500;
const outcomes = ['fixed', 'intentional', 'not_worth_it', 'wrong'];
export const deliveryReviewUsage = 'review --delivery ID';
export const resolveUsage = `review resolve REVIEW_ID FINDING_ID ${outcomes.join('|')} [--note TEXT]`;

export const usageError = (message: string): never => {
  console.error(message);
  process.exit(64);
};

export const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

export const notRunning = (directory: string): never => {
  console.error(
    `Pantheon daemon is not running (data dir ${directory}). Open the app, or run pnpm relaunch in the Pantheon repo.`,
  );
  return process.exit(2);
};

const git = (...args: string[]) => spawnSync('git', args, { encoding: 'utf8' });

export const projectRoot = () => {
  const result = git('rev-parse', '--path-format=absolute', '--git-common-dir');
  if (result.status !== 0) return usageError('Not inside a git repository.');
  return realpathSync(path.dirname(result.stdout.trim()));
};

export const sharedRef = (ref: string) => {
  const full = git('rev-parse', '--symbolic-full-name', '--verify', '-q', '--end-of-options', ref);
  if (/^refs\/(heads|tags|remotes)\//.test(full.stdout.trim()))
    return git(
      'rev-parse',
      '--abbrev-ref',
      '--verify',
      '-q',
      '--end-of-options',
      ref,
    ).stdout.trim();
  const commit = git('rev-parse', '--verify', '-q', '--end-of-options', `${ref}^{commit}`);
  return commit.status === 0 ? commit.stdout.trim() : ref;
};

const hardened = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'maintenance.auto=false',
  '-c',
  'gc.auto=0',
  '-c',
  'log.showSignature=false',
  '-c',
  'gpg.program=/usr/bin/false',
  '-c',
  'gpg.openpgp.program=/usr/bin/false',
  '-c',
  'gpg.x509.program=/usr/bin/false',
  '-c',
  'gpg.ssh.program=/usr/bin/false',
  '-c',
  'core.quotePath=false',
];
const noDrivers = ['--no-ext-diff', '--no-textconv'];

const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };
const unquoted = (header: string) =>
  header.replace(/"((?:[^"\\]|\\.)*)"/g, (_, quoted: string) => {
    const bytes: number[] = [];
    for (let index = 0; index < quoted.length; index++) {
      const char = String.fromCodePoint(quoted.codePointAt(index)!);
      if (char !== '\\') {
        bytes.push(...Buffer.from(char));
        index += char.length - 1;
        continue;
      }
      const next = quoted[++index]!;
      if (/[0-7]/.test(next)) {
        bytes.push(parseInt(quoted.slice(index, index + 3), 8));
        index += 2;
      } else bytes.push(escapes[next] ?? next.charCodeAt(0));
    }
    return Buffer.from(bytes).toString('utf8');
  });

const inRoot = (root: string, args: string[], failure?: string) => {
  const result = spawnSync('git', ['-C', root, ...hardened, ...args], {
    encoding: 'utf8',
    maxBuffer: 1 << 30,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
    },
  });
  if (result.status !== 0) {
    console.error(failure ?? (result.stderr?.trim() || `git ${args[0]} failed`));
    process.exit(2);
  }
  return result.stdout;
};

const defaultReviewBase = (here: string, root: string) => {
  const checkout = inRoot(here, ['rev-parse', '--show-toplevel']).trimEnd();
  if (realpathSync(checkout) !== root) {
    const [primary] = inRoot(here, ['worktree', 'list', '--porcelain', '-z']).split('\0\0');
    return primary
      ?.split('\0')
      .find((field) => field.startsWith('branch refs/heads/'))
      ?.slice(7);
  }
  const remotes = inRoot(here, ['remote']).trimEnd().split('\n').filter(Boolean);
  if (remotes.length !== 1) return undefined;
  const prefix = `refs/remotes/${remotes[0]}/`;
  const target = inRoot(here, ['for-each-ref', '--format=%(symref)', `${prefix}HEAD`]).trimEnd();
  return target.startsWith(prefix) ? target : undefined;
};

const rangeParts = (
  root: string,
  from: string,
  to: string,
): { parts: (string[] | undefined)[]; deleted: string[] } => {
  const range = [from, to, '--'];
  const fields = inRoot(root, ['diff', '--name-status', '-z', ...noDrivers, ...range]).split('\0');
  const deleted: string[] = [];
  const entries: { header: string; paths: string[] }[] = [];
  for (let index = 0; fields[index]; index++) {
    const status = fields[index]!;
    const paths = fields.slice(index + 1, index + (/^[RC]/.test(status) ? 3 : 2));
    index += paths.length;
    if (status === 'D') deleted.push(...paths);
    else entries.push({ header: `diff --git a/${paths[0]} b/${paths.at(-1)}`, paths });
  }
  if (!entries.length) {
    const sessionSubset = !deleted.length && process.env.PANTHEON_SESSION_ID;
    return { parts: sessionSubset ? [undefined] : [], deleted };
  }
  const patch = inRoot(root, [
    'diff',
    '--no-color',
    ...noDrivers,
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--diff-filter=d',
    ...range,
  ]);
  if (Buffer.byteLength(patch) <= PART_BYTES) return { parts: [undefined], deleted };
  const sizes = new Map<string, number>();
  for (const section of patch.split(/^(?=diff --git )/m)) {
    const header = unquoted(section.slice(0, section.indexOf('\n')));
    sizes.set(header, (sizes.get(header) ?? 0) + Buffer.byteLength(section));
  }
  const parts: { paths: string[]; bytes: number }[] = [];
  for (const { header, paths } of entries) {
    const bytes = sizes.get(header) ?? 0;
    const last = parts.at(-1);
    if (
      last &&
      last.bytes + bytes <= PART_BYTES &&
      last.paths.length + paths.length <= PART_PATHS
    ) {
      last.paths.push(...paths);
      last.bytes += bytes;
    } else parts.push({ paths, bytes });
  }
  if (parts.length > MAX_PARTS)
    usageError(
      `The range needs ${parts.length} review parts of at most ${PART_BYTES / 1024} KB, over ${MAX_PARTS}; review fewer files with --paths.`,
    );
  return { parts: parts.map((part) => part.paths), deleted };
};

export const currentBranch = () => {
  const result = git('symbolic-ref', '--short', '-q', 'HEAD');
  return result.status === 0 ? result.stdout.trim() : undefined;
};

export const sendCommand = async (
  daemon: Daemon,
  type: CommandType,
  input: Record<string, unknown>,
  timeout: number,
  expectedRevision: number | null = null,
) => {
  try {
    return await daemonRequest<{ receipt: unknown }>(daemon.url, '/v1/commands', {
      token: daemon.token,
      body: command(
        USER_PRINCIPAL_ID,
        type,
        input,
        expectedRevision,
        undefined,
        process.env.PANTHEON_SESSION_ID,
      ),
      timeout,
    });
  } catch (error) {
    if (daemon.dataDir !== undefined && !(await readHealth(daemon.url))) notRunning(daemon.dataDir);
    throw error;
  }
};

export const poll = async <T>(
  daemon: Daemon,
  method: string,
  key: string,
  id: string,
  done: (value: T) => boolean,
  each: (value: T) => void | Promise<void> = () => {},
) => {
  const url = new URL(`/v1/${method}`, daemon.url);
  url.searchParams.set(key, id);
  for (;;) {
    await delay(1000);
    let response: { ok: boolean; body: T };
    try {
      response = await daemonRequest<T>(daemon.url, url, { token: daemon.token, timeout: 5000 });
    } catch (error) {
      if (daemon.dataDir !== undefined && !(await readHealth(daemon.url)))
        notRunning(daemon.dataDir);
      throw error;
    }
    const value = response.body;
    if (!response.ok) throw new Error(JSON.stringify(value));
    await each(value);
    if (done(value)) return value;
  }
};

export const readHealth = async (url: string) => {
  try {
    const response = await daemonRequest<{
      service?: string;
      version?: string;
      build_time_ms?: unknown;
      restart_required?: string;
    }>(url, '/health', { timeout: 3000 });
    const health = response.body;
    if (!response.ok || health.service !== 'pantheon') return;
    return {
      ...health,
      build_time_ms: typeof health.build_time_ms === 'number' ? health.build_time_ms : undefined,
    };
  } catch {
    return undefined;
  }
};

export const stopForRestart = (health: { restart_required?: string } | undefined) => {
  if (!health?.restart_required) return;
  console.error(`${health.restart_required} Restart the daemon: pnpm relaunch`);
  process.exit(2);
};

export const STATUS_MS = 15_000;

export const watchRuntimes = (daemon: Daemon) => {
  const down = new Set<string>();
  let readAt = -Infinity;
  return async (review: Review) => {
    if (Date.now() - readAt < STATUS_MS) return;
    readAt = Date.now();
    const [health, statuses] = await Promise.all([
      readHealth(daemon.url),
      daemonRequest<unknown>(daemon.url, '/v1/runtime.status', {
        token: daemon.token,
        timeout: 5000,
      })
        .then(({ ok, body }) => (ok && Array.isArray(body) ? (body as RuntimeStatus[]) : undefined))
        .catch(() => undefined),
    ]);
    stopForRestart(health);
    const waiting = (review.executions ?? [])
      .filter((execution) => execution.state === 'queued' || execution.state === 'running')
      .map((execution) => execution.runtime);
    for (const { runtime, connection, enabled } of statuses ?? []) {
      if ((!waiting.includes(runtime) && !down.has(runtime)) || enabled === false) continue;
      if (connection?.connected === false && !down.has(runtime)) {
        down.add(runtime);
        console.error(
          `${runtime} is disconnected${connection.disconnected_since ? ` since ${connection.disconnected_since}` : ''}${connection.reason ? ` (${connection.reason})` : ''}; the review waits ${connection.disconnected_since ? 'while the daemon retries it' : 'for it'}.`,
        );
      } else if (connection?.connected === true && down.delete(runtime))
        console.error(`${runtime} reconnected`);
    }
  };
};

const printFinding = (finding: ReviewFinding) => {
  const mark = finding.resolution
    ? `resolved: ${finding.resolution.outcome}`
    : finding.blocking
      ? 'blocking'
      : 'report';
  console.log(`${finding.location} [${mark}] ${finding.runtime}: ${finding.impact}`);
  console.log(`  id: ${finding.id}`);
  console.log(`  quote: ${finding.quote}`);
  console.log(`  evidence: ${finding.evidence}`);
};

const resolve = async (
  connect: () => Daemon | Promise<Daemon>,
  positionals: string[],
  note?: string,
) => {
  const [reviewId, findingId, outcome] = positionals;
  if (positionals.length !== 3 || !outcomes.includes(outcome!))
    return usageError(`Usage: pantheon ${resolveUsage}`);
  try {
    const daemon = await connect();
    const url = new URL('/v1/review.read', daemon.url);
    url.searchParams.set('review_id', reviewId!);
    const read = await daemonRequest<Review>(daemon.url, url, {
      token: daemon.token,
      timeout: 5000,
    });
    const current = read.body;
    if (!read.ok) throw new Error(JSON.stringify(current));
    const sent = await sendCommand(
      daemon,
      'review.finding.resolve',
      {
        review_id: reviewId,
        finding_id: findingId,
        outcome,
        ...(note === undefined ? {} : { note }),
      },
      5000,
      current.revision,
    );
    if (!sent.ok) {
      console.error(JSON.stringify(sent.body, null, 2));
      return 2;
    }
  } catch (error) {
    console.error(String(error));
    return 2;
  }
  console.log(`${findingId}: ${outcome}`);
  return 0;
};

export async function readDelivery(daemon: Daemon, id: string): Promise<DeliveryView> {
  const url = new URL('/v1/delivery.read', daemon.url);
  url.searchParams.set('delivery_id', id);
  const response = await daemonRequest<DeliveryView>(daemon.url, url, {
    token: daemon.token,
    timeout: 5000,
  });
  if (!response.ok) throw new Error(JSON.stringify(response.body));
  return response.body;
}

function waitForReview(daemon: Daemon, started: Review) {
  console.error(`Review ${started.id} started: ${started.runtimes.join(', ')}`);
  const watch = watchRuntimes(daemon);
  return poll<Review>(
    daemon,
    'review.read',
    'review_id',
    started.id,
    (value) => value.state !== 'running',
    (value) => (value.state === 'running' ? watch(value) : undefined),
  );
}

async function reviewDelivery(daemon: Daemon, id: string): Promise<number> {
  const view = await readDelivery(daemon, id);
  const { delivery, base_sha: from_sha, head_sha: to_sha } = view;
  if (!view.can_review || !from_sha || !to_sha) {
    console.error(`Delivery ${id}: ${view.reason ?? view.stage}`);
    return 2;
  }
  console.error(`Delivery ${id}: review ${from_sha}..${to_sha} with ${delivery.reviewer}`);
  const sent = await sendCommand(
    daemon,
    'review.range',
    {
      delivery_id: id,
      root: delivery.root,
      base: `refs/heads/${delivery.target_branch}`,
      head: `refs/heads/${delivery.branch}`,
      expected_range: { from_sha, to_sha },
      expected_contract_version: delivery.contract?.version ?? 0,
    },
    60_000,
  );
  if (!sent.ok) {
    console.error(JSON.stringify(sent.body, null, 2));
    return 2;
  }
  const started = sent.body.receipt as Review;
  return printReview(await waitForReview(daemon, started), started.runtimes);
}

export const review = async (
  connect: () => Daemon | Promise<Daemon>,
  positionals: string[],
  values: {
    base?: string;
    runtime?: string[];
    fallback?: string[];
    note?: string;
    focus?: string;
    paths?: string;
    delivery?: string;
    'data-dir'?: string;
  },
) => {
  if (values.delivery !== undefined) {
    if (
      !values.delivery ||
      positionals.length ||
      values.base ||
      values.paths !== undefined ||
      values.runtime?.length ||
      values.fallback?.length ||
      values.focus !== undefined ||
      values.note !== undefined
    )
      usageError(`Usage: pantheon ${deliveryReviewUsage}`);
    return reviewDelivery(await connect(), values.delivery);
  }
  if (positionals[0] === 'resolve') return resolve(connect, positionals.slice(1), values.note);
  if (positionals.length > 1) usageError(`Usage: pantheon ${reviewUsage}`);
  let base = values.base,
    head = positionals[0];
  const separator = head?.indexOf('..') ?? -1;
  if (head && separator >= 0) {
    if (base) usageError('Give the base either with --base or in A..B, not both.');
    base = head.slice(0, separator);
    head = head.slice(separator + 2).replace(/^\./, '');
    if (!base || !head) usageError(`Usage: pantheon ${reviewUsage}`);
  }
  if (!base && (head || values.base !== undefined))
    return usageError(`Usage: pantheon ${reviewUsage}`);
  const root = projectRoot();
  const defaulted = !head;
  head ??= 'HEAD';
  const here = process.cwd();
  if (defaulted && inRoot(here, ['status', '--porcelain', '--untracked-files=normal']).trim())
    console.error('Uncommitted changes are not reviewed; only committed content is.');
  const commitOf = (ref: string) =>
    inRoot(
      here,
      ['rev-parse', '--verify', '-q', '--end-of-options', `${ref}^{commit}`],
      ref === 'HEAD' && defaulted
        ? 'HEAD has no commit to review. Make the first commit, then retry.'
        : `unknown revision: ${ref}`,
    ).trim();
  const to = commitOf(head);
  base ??= defaultReviewBase(here, root);
  if (!base)
    return usageError(
      'Cannot determine the review base. Choose the target branch with pantheon review --base REF.',
    );
  const from = inRoot(
    root,
    ['merge-base', '--end-of-options', commitOf(base), to],
    `${base} and ${head} share no history`,
  ).trim();
  const split =
    from === to
      ? { parts: [], deleted: [] }
      : values.paths === undefined
        ? rangeParts(root, from, to)
        : { parts: [values.paths.split(',').filter(Boolean)], deleted: [] };
  if (split.deleted.length) console.log(`LEFT OUT (deleted): ${split.deleted.join(', ')}`);
  const parts = split.parts;
  if (!parts.length) {
    console.error(
      split.deleted.length
        ? 'Only deleted files changed. To review them, pass their repository-relative paths with --paths.'
        : `No committed changes to review between ${base} and ${head}. Commit the intended changes or choose a different --base REF.`,
    );
    return 2;
  }
  const settled: { label: string; id?: string; code: number; blocking?: number }[] = [];
  for (const [index, paths] of parts.entries()) {
    const label = `PART ${index + 1}/${parts.length}`;
    let id: string | undefined;
    try {
      const daemon = await connect();
      if (index === 0)
        console.error(
          `Review range: merge base with ${base} (${from.slice(0, 12)}) to ${head} (${to.slice(0, 12)}).`,
        );
      const sent = await sendCommand(
        daemon,
        'review.range',
        {
          root,
          base: from,
          head: to,
          ...(values.focus === undefined ? {} : { focus: values.focus }),
          ...(paths ? { paths } : {}),
          ...(values.paths === undefined ? { exclude_deleted: true } : {}),
          ...(values.runtime?.length ? { runtimes: values.runtime } : {}),
          ...(values.fallback?.length ? { fallback: values.fallback } : {}),
        },
        60_000,
      );
      if (!sent.ok) {
        console.error(JSON.stringify(sent.body, null, 2));
        if (sent.body && typeof sent.body === 'object' && 'error' in sent.body) {
          if (sent.body.error === 'unsupported_capability')
            console.error(
              'Check pantheon runtime.status, then retry with --runtime NAME for an available read-only reviewer.',
            );
          if (
            sent.body.error === 'not_found' &&
            'message' in sent.body &&
            sent.body.message === `${root} is not a project root`
          )
            console.error(`Open ${root} as a project in Pantheon, then retry.`);
        }
        settled.push({ label, code: 2 });
        continue;
      }
      const started = sent.body.receipt as Review;
      id = started.id;
      if (parts.length > 1) console.log(`${label} ${started.id}`);
      const result = await waitForReview(daemon, started);
      const blocking = result.findings.filter(unresolvedBlocking).length;
      settled.push({ label, id: result.id, code: printReview(result, started.runtimes), blocking });
    } catch (error) {
      console.error(String(error));
      settled.push({ label, id, code: 2 });
    }
  }
  if (settled.length === 1) return settled[0]!.code;
  for (const part of settled)
    console.log(
      part.blocking === undefined
        ? `${part.label}${part.id ? ` ${part.id}` : ''}: error`
        : `${part.label} ${part.id}: ${['pass', 'fail', 'incomplete'][part.code]}, ${part.blocking} blocking`,
    );
  const codes = settled.map((part) => part.code);
  return codes.includes(1) ? 1 : codes.includes(2) ? 2 : 0;
};

const unresolvedBlocking = (finding: ReviewFinding) =>
  finding.status === 'open' && finding.blocking && !finding.resolution;

const printReview = (result: Review, asked: string[]) => {
  const open = result.findings.filter((finding) => finding.status === 'open');
  const located = open
    .filter((finding) => !finding.unlocated)
    .sort((a, b) => a.location.localeCompare(b.location, undefined, { numeric: true }));
  const unlocated = open.filter((finding) => finding.unlocated);
  located.forEach(printFinding);
  if (unlocated.length) {
    console.log('Without file:line:');
    unlocated.forEach(printFinding);
  }
  const verdicts = result.verdicts ?? [];
  for (const replaced of result.replacements ?? [])
    console.log(`${replaced.runtime}: replaced by ${replaced.by} (${replaced.reason})`);
  const reviewers = [...new Set([...asked, ...result.runtimes])].filter(
    (runtime) => !result.replacements?.some((replaced) => replaced.runtime === runtime),
  );
  for (const runtime of reviewers) {
    const mine = verdicts.filter((verdict) => verdict.runtime === runtime);
    const failed = result.executions?.find((execution) => execution.runtime === runtime);
    const why = [failed?.error_code, failed?.error?.split('\n')[0]].filter(Boolean).join(': ');
    if (!mine.length) console.log(`${runtime}: no verdict${why ? ` (${why})` : ''}`);
    for (const verdict of mine) console.log(`${runtime}: ${verdict.verdict} — ${verdict.summary}`);
  }
  if (result.incomplete) console.log(`incomplete: ${result.incomplete}`);
  if (open.some(unresolvedBlocking) || verdicts.some((verdict) => verdict.verdict === 'fail'))
    return 1;
  const passed = reviewers.every((runtime) =>
    verdicts.some((verdict) => verdict.runtime === runtime && verdict.verdict === 'pass'),
  );
  return result.state === 'completed' && !result.incomplete && passed ? 0 : 2;
};
