import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PANTHEON_VERSION } from '@pantheon/domain/version';

const requests: { method: string; url: string; body: string }[] = [];
let replies: { status: number; body: unknown }[] = [];
// The daemon's /health and runtime.status answers, kept out of requests and replies.
const healthy = {
  service: 'pantheon',
  protocol_version: 1,
  version: PANTHEON_VERSION,
  build_time_ms: Number.MAX_SAFE_INTEGER,
};
const olderCode =
  'The daemon runs older code. Restart Pantheon to load the new code; in a source checkout, run pnpm relaunch.';
let health: unknown = healthy;
let server: http.Server;
let dataDir: string;
let repo: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    encoding: 'utf8',
  });

const cli = (
  cwd: string,
  args: string[],
  answers: { status?: number; body: unknown }[],
  daemon: { health?: unknown; dataDir?: string } = {},
) => {
  requests.length = 0;
  replies = answers.map((answer) => ({ status: answer.status ?? 200, body: answer.body }));
  health = 'health' in daemon ? daemon.health : healthy;
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
    execFile(
      'node',
      [path.resolve('apps/cli/dist/index.js'), ...args, '--data-dir', daemon.dataDir ?? dataDir],
      { cwd, env: { ...process.env, PANTHEON_SESSION_ID: undefined } },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }),
    ),
  );
};
const sentInput = () => {
  const body = JSON.parse(requests[0]!.body) as {
    type: string;
    actor: string;
    input: Record<string, unknown>;
  };
  return body;
};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk));
    req.on('end', () => {
      if (req.url === '/health') {
        res.setHeader('Content-Type', 'application/json').end(JSON.stringify(health));
        return;
      }
      if (req.url === '/v1/runtime.status') {
        res.setHeader('Content-Type', 'application/json').end(JSON.stringify([]));
        return;
      }
      requests.push({ method: req.method!, url: req.url!, body });
      const reply = replies.shift() ?? { status: 500, body: { error: 'no reply queued' } };
      res.statusCode = reply.status;
      res.setHeader('Content-Type', 'application/json').end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'pantheon-cli-'));
  writeFileSync(path.join(dataDir, 'token'), 'user-token');
  writeFileSync(
    path.join(dataDir, 'daemon.json'),
    JSON.stringify({
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      token_file: path.join(dataDir, 'token'),
    }),
  );
  const parent = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pantheon-cli-repo-')));
  repo = path.join(parent, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'first');
  git(repo, 'checkout', '-q', '-b', 'feature', 'main');
  writeFileSync(path.join(repo, 'feature.txt'), 'feature\n');
  git(repo, 'add', 'feature.txt');
  git(repo, 'commit', '-q', '-m', 'feature');
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

const finding = (patch: Record<string, unknown>) => ({
  id: 'f',
  review_id: 'review-1',
  runtime: 'codex',
  round: 1,
  location: 'src/a.ts:2',
  quote: 'for (;;)',
  evidence: 'the loop has no exit',
  impact: 'Hangs',
  status: 'open',
  blocking: false,
  ...patch,
});
const reviewOf = (patch: Record<string, unknown>) => ({
  id: 'review-1',
  revision: 1,
  project_id: 'project-1',
  round: 1,
  runtimes: ['codex'],
  state: 'completed',
  findings: [],
  verdicts: [{ runtime: 'codex', verdict: 'pass', summary: 'looks fine', at: 1 }],
  session_ids: [],
  ...patch,
});
const running = reviewOf({ state: 'running', verdicts: [] });
const commit = (ref: string, cwd = repo) => git(cwd, 'rev-parse', `${ref}^{commit}`).trim();
const started: { status?: number; body: unknown } = { body: { receipt: running } };

describe('pnpm cli review', () => {
  it('reviews the current branch against --base, polls until done and prints the findings', async () => {
    const done = reviewOf({
      findings: [
        finding({
          id: 'f-leak',
          location: 'src/a.ts:10',
          impact: 'Leaks',
          quote: 'open()',
          evidence: 'never closed',
        }),
        finding({}),
        finding({
          id: 'f-name',
          location: 'overall',
          unlocated: true,
          impact: 'Naming',
          quote: 'x',
          evidence: 'y',
        }),
        finding({ location: 'src/b.ts:1', status: 'rejected', impact: 'Not printed' }),
        finding({ location: 'src/c.ts:1', status: 'stale', impact: 'Not printed' }),
      ],
    });
    const result = await cli(
      repo,
      ['review', '--base', 'main'],
      [{ body: { receipt: running } }, { body: running }, { body: done }],
    );
    const body = sentInput();
    expect(body).toMatchObject({
      type: 'review.range',
      actor: 'local-user',
      input: { root: repo, base: commit('main'), head: commit('feature') },
    });
    expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      'POST /v1/commands',
      'GET /v1/review.read?review_id=review-1',
      'GET /v1/review.read?review_id=review-1',
    ]);
    expect(result.stderr).toContain('Review review-1 started: codex');
    expect(result.stdout).toBe(
      [
        'src/a.ts:2 [report] codex: Hangs',
        '  id: f',
        '  quote: for (;;)',
        '  evidence: the loop has no exit',
        'src/a.ts:10 [report] codex: Leaks',
        '  id: f-leak',
        '  quote: open()',
        '  evidence: never closed',
        'Without file:line:',
        'overall [report] codex: Naming',
        '  id: f-name',
        '  quote: x',
        '  evidence: y',
        'codex: pass — looks fine',
        '',
      ].join('\n'),
    );
    expect(result.code).toBe(0);
  });

  it('resolves a finding at the current review revision and prints its outcome', async () => {
    const resolved = reviewOf({
      revision: 4,
      findings: [
        finding({
          resolution: { outcome: 'intentional', resolved_at: 1, resolved_by: 'local-user' },
        }),
      ],
    });
    const result = await cli(
      repo,
      ['review', 'resolve', 'review-1', 'f', 'intentional'],
      [
        { body: reviewOf({ revision: 3, findings: [finding({})] }) },
        { body: { receipt: resolved } },
      ],
    );
    expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      'GET /v1/review.read?review_id=review-1',
      'POST /v1/commands',
    ]);
    expect(JSON.parse(requests[1]!.body)).toMatchObject({
      type: 'review.finding.resolve',
      actor: 'local-user',
      expected_revision: 3,
      input: { review_id: 'review-1', finding_id: 'f', outcome: 'intentional' },
    });
    expect(result.stdout).toBe('f: intentional\n');
    expect(result.code).toBe(0);
  });
});

const landingOf = (patch: Record<string, unknown>) => ({
  id: 'landing-1',
  revision: 1,
  project_id: 'project-1',
  root: '/repo',
  branch: 'feature',
  target_branch: 'main',
  workspace_id: 'workspace-1',
  state: 'running',
  ...patch,
});
const gate = (patch: Record<string, unknown>) => ({
  name: 'test',
  argv: ['pnpm', 'test'],
  exit_code: 0,
  duration_ms: 2500,
  timed_out: false,
  output: '',
  state: 'passed',
  ...patch,
});

describe('pnpm cli land', () => {
  it('lands the current branch with the given message', async () => {
    const result = await cli(
      repo,
      ['land', '--message', 'One commit'],
      [
        { body: { receipt: landingOf({ state: 'queued' }) } },
        { body: landingOf({ gate_results: [gate({})] }) },
        { body: landingOf({ state: 'landed', from_sha: '0123456789ab', to_sha: 'abcdef012345' }) },
      ],
      { health: { ...healthy, build_time_ms: undefined } },
    );
    expect(result.stderr.split('\n')).toContain(olderCode);
    expect(sentInput()).toMatchObject({
      type: 'project.land',
      actor: 'local-user',
      input: { root: repo, branch: 'feature', message: 'One commit' },
    });
    expect(requests.slice(1).map((request) => request.url)).toEqual([
      '/v1/project.landing.read?landing_id=landing-1',
      '/v1/project.landing.read?landing_id=landing-1',
    ]);
    expect(result.stderr).toContain('gate 1 test passed 2.5s');
    expect(result.code).toBe(0);
  });

  it('cancels the running landing of the current branch with --cancel', async () => {
    const result = await cli(
      repo,
      ['land', '--cancel'],
      [{ body: landingOf({}) }, { body: { receipt: landingOf({ cancel_requested: true }) } }],
    );
    expect(requests.map((request) => request.method)).toEqual(['GET', 'POST']);
    const found = new URL(requests[0]!.url, 'http://daemon');
    expect(found.pathname).toBe('/v1/project.landing.find');
    expect(Object.fromEntries(found.searchParams)).toEqual({ root: repo, branch: 'feature' });
    expect(JSON.parse(requests[1]!.body)).toMatchObject({
      type: 'project.landing.cancel',
      actor: 'local-user',
      input: { landing_id: 'landing-1' },
    });
    expect(result.stdout).toBe('cancelled landing-1\n');
    expect(result.code).toBe(0);
  });
});

describe('pnpm cli review and land without a running daemon', () => {
  it('exits 2 without daemon.json', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pantheon-cli-stopped-'));
    for (const args of [['review', '--base', 'main'], ['land']]) {
      const result = await cli(repo, args, [started], { dataDir: dir });
      expect(result.stderr).toContain(
        `Pantheon daemon is not running (data dir ${dir}). Open the app, or run pnpm relaunch in the Pantheon repo.\n`,
      );
      expect(result.code).toBe(2);
      expect(requests).toEqual([]);
    }
  });
});
