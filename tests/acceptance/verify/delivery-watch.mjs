// Run with --out DIR. --app /path/Pantheon.app selects the packaged renderer and daemon.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '../../../apps/cli/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../../../apps/cli/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import { command, USER_PRINCIPAL_ID } from '@pantheon/protocol';
import { connect } from '../lib/cdp.mjs';
import { checkDesktopBuild, launchDesktopApp, projectShown } from '../lib/desktop-app.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const opt = (k) => {
  const at = process.argv.indexOf(k);
  return at < 0 ? null : path.resolve(process.argv[at + 1]);
};
const out = opt('--out'),
  app = opt('--app');
if (!out) throw Error('Specify a new --out directory');
mkdirSync(out, { recursive: true });
if (existsSync(path.join(out, 'watch-result.json')))
  throw Error('Output already contains a receipt');
const cache = path.join(root, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const workspace = mkdtempSync(path.join(cache, 'watch-e2e-')),
  data = path.join(workspace, 'state'),
  home = path.join(workspace, 'home');
mkdirSync(data);
mkdirSync(home);
const resources = app ? path.join(app, 'Contents/Resources') : null,
  node = resources ? path.join(resources, 'node/bin/node') : process.execPath;
Object.assign(process.env, {
  HOME: home,
  PATH: path.dirname(node) + ':/usr/bin:/bin',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  PANTHEON_DATA_DIR: data,
  PANTHEON_ALLOW_FIXTURE: '1',
  NO_PROXY: '127.0.0.1,localhost',
});
const environment = Object.fromEntries(
  [
    'HOME',
    'PATH',
    'TMPDIR',
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_NOSYSTEM',
    'PANTHEON_DATA_DIR',
    'PANTHEON_ALLOW_FIXTURE',
    'NO_PROXY',
  ]
    .filter((k) => process.env[k])
    .map((k) => [k, process.env[k]]),
);
const proof = {
  fixture_only: true,
  package: !!app,
  provider_calls: 0,
  checks: [],
  scenarios: [],
  daemon_processes: [],
  errors: [],
};
const check = (what, ok) => {
  proof.checks.push({ what, ok: Boolean(ok) });
  assert.ok(ok, what);
};
const button = (name) => ({ role: 'button', name, exact: true });
const git = (dir, ...args) =>
  execFileSync(
    '/usr/bin/git',
    ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd: dir, encoding: 'utf8', env: environment },
  ).trim();
const steps = (script) => 'fixture-script\n' + JSON.stringify(script);
const serial = (n) =>
  readFileSync(n, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
const reviewSends = (tag) => {
  const f = path.join(workspace, 'reviewer-sends.jsonl');
  return existsSync(f) ? serial(f).filter((e) => e.tag === tag) : [];
};
let child, server, gui, page, port;
const wait = async (name, read, accept, ms = 35000) => {
  const until = Date.now() + ms;
  let last;
  while (Date.now() < until) {
    last = await read();
    if (accept(last)) return last;
    await delay(160);
  }
  throw Error('Timed out waiting for ' + name);
};
async function start() {
  const fd = openSync(path.join(workspace, 'daemon.log'), 'a', 0o600);
  child = fork(
    fileURLToPath(new URL('../lib/delivery-watch-service.mjs', import.meta.url)),
    [workspace, ...(resources ? [resources] : [])],
    { execPath: node, env: environment, cwd: root, stdio: ['ignore', fd, fd, 'ipc'] },
  );
  closeSync(fd);
  server = await Promise.race([
    once(child, 'message').then(([m]) => m),
    once(child, 'exit').then(([c]) => {
      throw Error('Fixture failed to boot: ' + c + '; ' + workspace);
    }),
  ]);
  proof.daemon_processes.push(child.pid);
}
async function stop(crash = false) {
  if (!child) return;
  const worker = child;
  child = null;
  const ended = once(worker, 'exit');
  if (crash) worker.kill('SIGKILL');
  else worker.send('stop');
  const [code, signal] = await ended;
  assert.ok(crash ? signal === 'SIGKILL' : code === 0);
}
async function restart() {
  await stop(true);
  await start();
}
async function query(key, args) {
  const resp = await fetch(server.url + '/v1/' + key + '?' + new URLSearchParams(args), {
    headers: { Authorization: 'Bearer ' + server.token },
  });
  if (!resp.ok) throw Error(key + ' read ' + resp.status);
  return resp.json();
}
async function call(key, args, revision = null) {
  const resp = await fetch(server.url + '/v1/commands', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + server.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(command(USER_PRINCIPAL_ID, key, args, revision)),
  });
  const body = await resp.json();
  if (!resp.ok)
    throw Error(
      key + ' ' + resp.status + ' ' + (body.error?.code ?? '') + ' ' + (body.error?.message ?? ''),
    );
  return body.receipt;
}
async function windowFor(name) {
  gui = await launchDesktopApp({
    repoRoot: root,
    dataDir: data,
    deadline: Date.now() + 45000,
    executable: app ? path.join(app, 'Contents/MacOS/Pantheon') : undefined,
  });
  port = gui.port;
  page = await connect(port, Date.now() + 85000, { evidenceDir: out });
  const switcher = button('切换项目');
  await page.waitFor(
    "Boolean(document.querySelector('button[aria-label=切换项目]') || document.querySelector('nav[aria-label=项目]'))",
    'project selection ready',
  );
  if (
    await page.evaluate(
      "!!document.querySelector('button[aria-label=切换项目]') && !document.querySelector('button[aria-label=切换项目]').textContent.includes(" +
        JSON.stringify(name) +
        ')',
    )
  ) {
    await page.click(switcher);
    await page.click({ role: 'menuitemradio', name, exact: false });
  }
  await page.waitFor(projectShown(name), 'the exact test project');
  if (app)
    assert.equal(
      await page.evaluate("location.protocol==='file:' && location.href.includes('app.asar')"),
      true,
    );
  await page.click(button('项目'));
  if (!(await page.evaluate("!!document.querySelector('section[aria-label=交付]')")))
    await page.click(button('交付'));
}
async function closeWindow() {
  if (!gui) return;
  page?.close();
  page = null;
  const former = gui;
  gui = null;
  const receipt = await former.stop();
  assert.ok(receipt.stopped);
  await assert.rejects(fetch('http://127.0.0.1:' + port + '/json'));
  return { pid: former.pid, stopped: true, debugger_port_closed: true };
}
const shownId = (id) =>
  "[...document.querySelectorAll('[title]')].some((n) => n.title === " + JSON.stringify(id) + ')';
async function project(name) {
  const repo = path.join(workspace, name);
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Watch fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(path.join(repo, 'answer.txt'), '0\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Initial answer');
  const project_id = (await call('project.open', { name, roots: [repo] })).id;
  const board = () => query('board', { project_id });
  const writer = await call('session.create', {
    project_id,
    runtime: 'fixture-writer',
    workspace: 'worktree',
    input: steps([{ say: 'Ready.' }]),
  });
  const idle = () =>
    wait('writer idle', board, (b) => {
      const rows = b.session_turns.filter((t) => t.session_id === writer.id);
      return rows.length > 0 && rows.every((t) => t.state === 'completed');
    });
  await idle();
  const work = git(repo, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((x) => x.startsWith('worktree '))
    .map((x) => x.slice(9))
    .find((x) => x !== repo);
  assert.ok(work);
  const branch = 'accepted-work';
  git(work, 'switch', '-qc', branch);
  const base = git(repo, 'rev-parse', 'main');
  const d = await call('delivery.create', {
    project_id,
    root: repo,
    branch,
    target_branch: 'main',
    title: name,
    writer: 'fixture-writer',
    reviewer: 'fixture',
    criteria: ['Deliver a new answer.'],
  });
  const read = () => query('delivery.read', { delivery_id: d.id });
  const jobs = () => query('project.delivery_dispatches', { project_id });
  await windowFor(name);
  await page.click(button('签收此版本'));
  await page.click(button('选择原生写手会话'));
  await page.click({ role: 'combobox', name: '接收会话', exact: true });
  await page.click({ role: 'option', name: writer.id, exact: false });
  await page.click(button('发送只读交接'));
  const handoff = (
    await wait('writer explicitly accepts', read, (v) => v.handoffs?.[0]?.state === 'accepted')
  ).handoffs[0];
  await idle();
  check(
    'Writer accepted in the exact native session without changing Git: ' + name,
    handoff.session_id === writer.id && git(work, 'rev-parse', 'HEAD') === base,
  );
  return { name, repo, project_id, board, writer, work, branch, base, d, read, jobs, handoff };
}
async function arm(p) {
  const before = (await p.read()).watches?.[0]?.id;
  await page.click(button('设置提交监听'));
  await page.waitFor(
    `(() => { const form=document.querySelector('section[aria-label="提交后自动审查"] .dl-form'); if (!form) return false; const exact=[...form.querySelectorAll('[title]')].map(n=>n.title); const text=form.innerText; return exact.filter((v)=>v===${JSON.stringify(p.base)}).length===2 && exact.includes(${JSON.stringify(p.repo)}) && exact.includes(${JSON.stringify(p.writer.id)}) && text.includes(${JSON.stringify(p.branch)}) && text.includes(${JSON.stringify(p.base.slice(0, 8))}); })()`,
    'both exact SHA values on hover in the authorization preview',
  );
  await page.click(button('授权下一次提交外审'));
  const v = await wait('authorized watch', p.read, (x) => {
    const w = x.watches?.[0];
    return w && w.id !== before && w.state === 'armed';
  });
  const w = v.watches[0];
  check(
    'Authorization binds the signed handoff and an unconsumed watch: ' + p.name,
    w.handoff_id === p.handoff.id &&
      w.contract_version === 1 &&
      !w.dispatch_id &&
      w.expires_at > Date.now(),
  );
  return w;
}
async function writerCommit(p, tag) {
  const current = await p.board(),
    s = current.sessions.find((x) => x.id === p.writer.id);
  const review = [
    {
      tool: { name: 'review_verdict', arguments: { verdict: 'pass', summary: 'Verified answer' } },
    },
  ];
  const receipt = await call(
    'session.send',
    {
      session_id: p.writer.id,
      input: steps([
        { write: { path: 'answer.txt', text: '42\n' } },
        { commit: tag + '\n' + steps(review) },
      ]),
    },
    s.revision,
  );
  await wait('the separately authorized writer commits', p.board, (b) =>
    b.session_turns.some((t) => t.id === receipt.id && t.state === 'completed'),
  );
  const head = git(p.work, 'rev-parse', 'HEAD');
  check(
    'The separate writer turn produced an actual file-changing descendant: ' + p.name,
    head !== p.base &&
      git(p.work, 'show', head + ':answer.txt') === '42' &&
      git(p.work, 'status', '--porcelain') === '',
  );
  return { turn_id: receipt.id, head };
}
async function budget(p, tokens) {
  const policy = await query('workflow.policy', { project_id: p.project_id });
  return call(
    'workflow.policy.set',
    { project_id: p.project_id, project_budget: { input_tokens: tokens } },
    policy.revision || null,
  );
}
async function capture(p, watch, commit, state) {
  const view = await wait('captured watch ' + state, p.read, (v) =>
    v.watches?.some((w) => w.id === watch.id && w.dispatch_state === state),
  );
  const w = view.watches.find((x) => x.id === watch.id),
    jobs = await p.jobs(),
    dis = jobs.find((j) => j.id === w.dispatch_id);
  check(
    'Exactly one dispatch binds the watch, contract and captured Git range: ' + p.name,
    jobs.length === 1 &&
      dis?.watch_id === w.id &&
      dis.base_sha === p.base &&
      dis.head_sha === commit.head &&
      dis.reviewer === 'fixture' &&
      dis.contract_version === 1 &&
      w.observed_head_sha === commit.head &&
      w.observed_base_sha === p.base &&
      w.observed_target_sha === p.base,
  );
  return { view, w, dis };
}
async function personalBrief(p) {
  const key = await call('personal.key.create', { label: 'Isolated watch acceptance' });
  const client = new Client({ name: 'fixture-watch-reader', version: '1.0' });
  try {
    const cli = resources
      ? path.join(resources, 'cli/dist/index.js')
      : path.join(root, 'apps/cli/dist/index.js');
    await client.connect(
      new StdioClientTransport({
        command: node,
        args: [cli, 'mcp', '--personal'],
        env: {
          ...environment,
          PANTHEON_DAEMON_URL: server.url,
          PANTHEON_PERSONAL_TOKEN_FILE: key.token_file,
        },
        stderr: 'pipe',
      }),
    );
    const r = await client.callTool({
      name: 'project_delivery_brief',
      arguments: { project_id: p.project_id },
    });
    assert.ok(!r.isError);
    return JSON.parse(r.content[0].text).deliveries.find((d) => d.id === p.d.id);
  } finally {
    await client.close();
    await call('personal.key.revoke', { key_id: key.key_id });
  }
}
async function needs(p) {
  const result = await query('needs_you.list', { project_id: p.project_id });
  return result.items.filter((i) => i.kind === 'delivery_attention' && i.delivery_id === p.d.id);
}
async function readAttention(p, w, receipt) {
  const rows = await needs(p);
  check(
    'Exactly one outstanding personal decision identifies the unknown delivery',
    rows.length === 1 && rows[0].delivery_attention === 'delivery_unknown',
  );
  const source = rows[0].source.id;
  await page.click(button('交付'));
  await page.waitFor(
    "!document.querySelector('section[aria-label=交付]')",
    'return to the project before using its attention entry',
  );
  const pop = { role: 'button', name: '件事等你', exact: false };
  await page.click(pop);
  const group = { role: 'group', name: p.name, exact: true };
  await page.waitFor(
    "Boolean([...document.querySelectorAll('[role=group]')].find(el=>el.getAttribute('aria-label')==='Unknown watch' && el.innerText.includes('送达情况待核实')))",
    'the delivery attention reason in its own project',
  );
  receipt.attention_shot = await page.screenshot('watch-attention');
  await page.click({ ...button('打开交付'), within: group });
  await page.waitFor(
    '!!document.querySelector(\'article[aria-label="Unknown watch"]\') && ' + shownId(w.id),
    'the delivery selected from this exact attention item',
  );
  check(
    'Opening the item navigates to its delivery without marking it read',
    (await needs(p))[0]?.source.id === source,
  );
  await page.click(pop);
  await page.click({ ...button('更多操作：' + p.name), within: group });
  await page.click({ role: 'menuitem', name: '标为已读', exact: true });
  await wait(
    'marked attention disappears',
    () => needs(p),
    (r) => !r.some((i) => i.source.id === source),
  );
  receipt.attention_id = source;
  await closeWindow();
  await restart();
  await windowFor(p.name);
  const back = await p.read();
  await page.waitFor(shownId(w.id), 'the original watch remains after marking its attention read');
  check(
    'Explicit read survives a daemon and desktop restart while unknown remains in delivery history',
    !(await needs(p)).some((i) => i.source.id === source) &&
      back.watches.some((i) => i.id === w.id && i.dispatch_state === 'unknown') &&
      reviewSends('WATCH_RECEIPT_LOST').length === 1,
  );
}
function checkSql() {
  const db = new DatabaseSync(path.join(data, 'control.sqlite'), { readOnly: true });
  try {
    for (const scenario of proof.scenarios) {
      const linked = db
        .prepare(
          `SELECT w.id AS watch,d.id AS dispatch,r.id AS review FROM delivery_watches w JOIN delivery_dispatches d ON d.id=w.data->>'$.dispatch_id' AND d.data->>'$.watch_id'=w.id JOIN reviews r ON r.id=d.data->>'$.review_id' AND r.data->>'$.delivery_dispatch_id'=d.id WHERE w.id=? AND w.data->>'$.delivery_id'=?`,
        )
        .all(scenario.watch_id, scenario.delivery_id);
      check(
        'SQLite contains the same unique watch → dispatch → review chain: ' + scenario.scope,
        linked.length === 1 &&
          linked[0].dispatch === scenario.dispatch_id &&
          linked[0].review === scenario.review_id,
      );
    }
  } finally {
    db.close();
  }
}
async function normal() {
  const p = await project('Normal watch'),
    receipt = {
      scope: 'normal',
      project_id: p.project_id,
      delivery_id: p.d.id,
      base: p.base,
      handoff_id: p.handoff.id,
      writer_session_id: p.writer.id,
    };
  proof.scenarios.push(receipt);
  const cancel = await arm(p);
  await page.click(button('撤销监听授权'));
  await wait('watch cancelled before source changes', p.read, (v) =>
    v.watches.some((w) => w.id === cancel.id && w.state === 'cancelled'),
  );
  check(
    'An explicit revoke leaves no review or dispatch',
    (await p.jobs()).length === 0 && (await p.read()).reviews.length === 0,
  );
  receipt.revoked_watch_id = cancel.id;
  const w = await arm(p);
  receipt.watch_id = w.id;
  receipt.armed_shot = await page.screenshot('watch-authorized');
  receipt.window_absent = await closeWindow();
  await restart();
  const armed = (await p.read()).watches.find((x) => x.id === w.id);
  check(
    'Armed authorization survived daemon process loss while the project window was closed',
    armed?.state === 'armed' && !armed.dispatch_id,
  );
  await budget(p, 1);
  const meter = await call('session.create', {
    project_id: p.project_id,
    runtime: 'fixture-meter',
    workspace: 'worktree',
    input: steps([{ say: 'metered completed turn' }]),
  });
  await wait('one reported fixture turn', p.board, (b) =>
    b.session_turns.some(
      (t) => t.session_id === meter.id && t.state === 'completed' && t.usage?.input_tokens >= 1,
    ),
  );
  const c = await writerCommit(p, 'WATCH_EXACT');
  receipt.writer = c;
  const queued = await capture(p, w, c, 'queued');
  await wait(
    'project budget blocks this dispatch',
    p.jobs,
    (rows) => rows[0]?.reason === 'project_budget_exhausted',
  );
  check(
    'Exhausted budget holds the single captured dispatch with zero reviewer sends',
    !queued.dis.review_id && reviewSends('WATCH_EXACT').length === 0,
  );
  receipt.dispatch_id = queued.dis.id;
  await restart();
  const held = await wait(
    'original budget hold after restart',
    p.jobs,
    (rows) => rows[0]?.reason === 'project_budget_exhausted',
  );
  check(
    'Committed watch consumption survived another daemon process loss',
    held[0].id === queued.dis.id &&
      held[0].state === 'queued' &&
      reviewSends('WATCH_EXACT').length === 0,
  );
  const busy = await call('session.create', {
    project_id: p.project_id,
    runtime: 'fixture',
    workspace: 'worktree',
    input: steps([{ wait: 4200 }, { say: 'slot released' }]),
  });
  await wait('occupied reviewer slot', p.board, (b) =>
    b.session_turns.some((t) => t.session_id === busy.id && t.state === 'running'),
  );
  await budget(p, 100000);
  await wait('reviewer capacity hold', p.jobs, (rows) => rows[0]?.reason === 'reviewer_capacity');
  check(
    'Releasing budget while the reviewer is occupied keeps the original authorization queued',
    reviewSends('WATCH_EXACT').length === 0,
  );
  const { w: done, dis: job, view } = await capture(p, w, c, 'completed');
  const rev = view.reviews.find((r) => r.id === job.review_id),
    sends = reviewSends('WATCH_EXACT');
  check(
    'Exactly one reviewer request and one range review completed without a window',
    sends.length === 1 &&
      view.reviews.length === 1 &&
      rev?.state === 'completed' &&
      rev.head_sha === c.head &&
      rev.verdicts.some((x) => x.verdict === 'pass') &&
      job.acknowledged_at &&
      done.review_id === job.review_id &&
      git(p.repo, 'rev-parse', 'main') === p.base,
  );
  receipt.review_id = rev.id;
  receipt.transport = sends[0];
  receipt.holds = ['project_budget_exhausted', 'reviewer_capacity'];
  await restart();
  await delay(1400);
  const final = await p.read(),
    summary = (await query('project.delivery_brief', { project_id: p.project_id })).deliveries.find(
      (d) => d.id === p.d.id,
    );
  check(
    'Durable history and the project brief agree on the unchanged watch, dispatch and review',
    summary.watch.id === w.id &&
      summary.watch.dispatch_id === job.id &&
      summary.watch.review_id === rev.id &&
      final.watches.some((x) => x.id === cancel.id && !x.dispatch_id) &&
      final.reviews.length === 1 &&
      reviewSends('WATCH_EXACT').length === 1,
  );
  await windowFor(p.name);
  await page.waitFor(shownId(w.id), 'the original watch receipt in a reopened desktop window');
  receipt.receipt_shot = await page.screenshot('watch-reviewed');
  await closeWindow();
}
async function unknown() {
  const p = await project('Unknown watch'),
    w = await arm(p),
    receipt = { scope: 'unknown', project_id: p.project_id, delivery_id: p.d.id, watch_id: w.id };
  proof.scenarios.push(receipt);
  await closeWindow();
  const c = await writerCommit(p, 'WATCH_RECEIPT_LOST');
  const { dis } = await capture(p, w, c, 'unknown');
  const first = reviewSends('WATCH_RECEIPT_LOST');
  check(
    'A lost native receipt is recorded as unknown after exactly one attempted send',
    first.length === 1 && dis.reason === 'native_delivery_unknown',
  );
  await restart();
  await delay(2300);
  const brief = (
    await query('project.delivery_brief', { project_id: p.project_id })
  ).deliveries.find((d) => d.id === p.d.id);
  const jobs = await p.jobs(),
    view = await p.read();
  check(
    'Unknown did not resend across restart; the same watch and review remain actionable',
    first.length === reviewSends('WATCH_RECEIPT_LOST').length &&
      jobs.length === 1 &&
      jobs[0].id === dis.id &&
      jobs[0].state === 'unknown' &&
      view.reviews.length === 1 &&
      brief.watch.id === w.id &&
      brief.watch.dispatch_state === 'unknown',
  );
  await windowFor(p.name);
  await page.waitFor(
    "document.body.innerText.includes('审查送达待核实') && " + shownId(w.id),
    'the exact watch and its unknown native receipt',
  );
  const personal = await personalBrief(p);
  check(
    'The actual personal MCP key reads the same watch without private context',
    personal.watch.id === w.id &&
      personal.watch.dispatch_state === 'unknown' &&
      personal.watch.review_id === dis.review_id &&
      !JSON.stringify(personal).includes('Deliver a new answer.'),
  );
  receipt.receipt_shot = await page.screenshot('watch-unknown');
  receipt.dispatch_id = dis.id;
  receipt.review_id = dis.review_id;
  receipt.head = c.head;
  receipt.native_attempts_after_restart = 1;
  await readAttention(p, w, receipt);
  await closeWindow();
}
try {
  if (!app) assert.ok((await checkDesktopBuild(root)).fresh, 'Rebuild current desktop bundle');
  await start();
  await normal();
  await unknown();
  checkSql();
  check(
    'All daemon reopens used distinct real processes',
    new Set(proof.daemon_processes).size === 6,
  );
  proof.passed = true;
} catch (error) {
  proof.passed = false;
  proof.errors.push(error.message);
  console.error(error);
} finally {
  if (gui) await closeWindow().catch((e) => proof.errors.push(e.message));
  if (child) await stop().catch((e) => proof.errors.push(e.message));
  writeFileSync(path.join(out, 'watch-result.json'), JSON.stringify(proof, null, 2) + '\n');
  console.log(
    JSON.stringify({
      passed: proof.passed,
      checks: proof.checks.length,
      errors: proof.errors,
      workspace,
    }),
  );
  if (!proof.passed || proof.errors.length) process.exitCode = 1;
}
