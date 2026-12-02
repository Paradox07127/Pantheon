// Real Electron + independent daemon processes. Supply --app for an extracted trial bundle.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { command, USER_PRINCIPAL_ID } from '@pantheon/protocol';
import { connect } from '../lib/cdp.mjs';
import { checkDesktopBuild, launchDesktopApp, projectShown } from '../lib/desktop-app.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url)),
  opt = (k) => {
    const i = process.argv.indexOf(k);
    return i < 0 ? null : path.resolve(process.argv[i + 1]);
  };
const out = opt('--out'),
  app = opt('--app');
assert.ok(out);
mkdirSync(out, { recursive: true });
assert.ok(!existsSync(path.join(out, 'inbox-result.json')));
const cache = path.join(root, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const workspace = mkdtempSync(path.join(cache, 'inbox-e2e-')),
  data = path.join(workspace, 'state'),
  home = path.join(workspace, 'home'),
  crashfile = path.join(workspace, 'test-crash-point');
for (const d of [data, home]) mkdirSync(d);
const res = app && path.join(app, 'Contents/Resources'),
  node = res ? path.join(res, 'node/bin/node') : process.execPath;
const env = {
  HOME: home,
  PATH: path.dirname(node) + ':/usr/bin:/bin',
  PANTHEON_DATA_DIR: data,
  PANTHEON_ALLOW_FIXTURE: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  NO_PROXY: '127.0.0.1,localhost',
};
Object.assign(process.env, env);
const proof = {
  fixture_only: true,
  live_provider_calls: 0,
  packaged: !!app,
  checks: [],
  shots: [],
  daemon_pids: [],
  errors: [],
};
const check = (name, ok) => {
  proof.checks.push({ name, ok: !!ok });
  assert.ok(ok, name);
};
const wait = async (name, read, pred, ms = 35000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await read();
    if (pred(v)) return v;
    await delay(150);
  }
  throw Error('Timed out: ' + name);
};
const dbpath = path.join(data, 'control.sqlite');
const dbread = (f) => {
  const db = new DatabaseSync(dbpath, { readOnly: true });
  try {
    return f(db);
  } finally {
    db.close();
  }
};
const git = (cwd, ...args) =>
  execFileSync(
    '/usr/bin/git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args],
    { cwd, env, encoding: 'utf8' },
  ).trim();
let child, da, page, gui;
async function boot() {
  const fd = openSync(path.join(workspace, 'daemon.log'), 'a', 0o600);
  child = fork(
    fileURLToPath(new URL('../lib/delivery-inbox-service.mjs', import.meta.url)),
    [workspace, ...(res ? [res] : [])],
    { execPath: node, env, stdio: ['ignore', fd, fd, 'ipc'], cwd: root },
  );
  closeSync(fd);
  da = await Promise.race([
    once(child, 'message').then(([x]) => x),
    once(child, 'exit').then(([c]) => {
      throw Error('Fixture daemon startup failed ' + c);
    }),
  ]);
  proof.daemon_pids.push(child.pid);
}
async function stop() {
  if (!child) return;
  const c = child;
  child = null;
  const exit = once(c, 'exit');
  c.send('stop');
  assert.equal((await exit)[0], 0);
}
async function trim() {
  const result = once(child, 'message');
  child.send('trim');
  const [m] = await result;
  assert.equal(m.remaining_old, 0);
  return m.trimmed;
}
const query = async (method, args = {}) => {
  const r = await fetch(da.url + '/v1/' + method + '?' + new URLSearchParams(args), {
    headers: { Authorization: 'Bearer ' + da.token },
  });
  if (!r.ok) throw Error(method + ' ' + r.status);
  return r.json();
};
const submit = async (type, input, revision = null) => {
  const r = await fetch(da.url + '/v1/commands', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + da.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(command(USER_PRINCIPAL_ID, type, input, revision)),
  });
  return { status: r.status, ...(await r.json()) };
};
const call = async (...args) => {
  const r = await submit(...args);
  if (r.status !== 200)
    throw Error(
      args[0] +
        ': ' +
        JSON.stringify({ code: r.error?.code ?? r.error, message: r.message ?? r.error?.message }),
    );
  return r.receipt;
};
const button = (name) => ({ role: 'button', name, exact: true });
async function windowFor(p) {
  gui = await launchDesktopApp({
    repoRoot: root,
    dataDir: data,
    deadline: Date.now() + 45000,
    executable: app && path.join(app, 'Contents/MacOS/Pantheon'),
  });
  page = await connect(gui.port, Date.now() + 130000, { evidenceDir: out });
  await page.waitFor(
    "Boolean(document.querySelector('button[aria-label=切换项目]') || document.querySelector('nav[aria-label=项目]'))",
    'project selector',
  );
  if (
    await page.evaluate(
      "!!document.querySelector('button[aria-label=切换项目]') && !document.querySelector('button[aria-label=切换项目]').textContent.includes(" +
        JSON.stringify(p.name) +
        ')',
    )
  ) {
    await page.click(button('切换项目'));
    await page.click({ role: 'menuitemradio', name: p.name, exact: false });
  }
  await page.waitFor(projectShown(p.name), 'the exact project');
  if (app)
    assert.ok(
      await page.evaluate("location.protocol==='file:'&&location.href.includes('app.asar')"),
    );
  await page.click(button('项目'));
  if (!(await page.evaluate("!!document.querySelector('section[aria-label=交付]')")))
    await page.click(button('交付'));
}
async function closeWindow() {
  if (!gui) return;
  page?.close();
  page = null;
  const w = gui;
  gui = null;
  assert.ok((await w.stop()).stopped);
  await assert.rejects(fetch('http://127.0.0.1:' + w.port + '/json'));
}
const journal = () => {
  const f = path.join(workspace, 'coordinator-send.jsonl');
  return existsSync(f)
    ? readFileSync(f, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((x) => JSON.parse(x))
    : [];
};
async function project(name) {
  const repo = path.join(workspace, name);
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Inbox acceptance');
  git(repo, 'config', 'user.email', 'inbox@example.invalid');
  writeFileSync(path.join(repo, 'answer.txt'), '0\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Initial answer');
  const p = await call('project.open', { name, roots: [repo] });
  return { id: p.id, name, repo, base: git(repo, 'rev-parse', 'main') };
}
const inbox = (p, extra = {}) =>
  query('project.delivery_inbox', { project_id: p.id, status: 'all', limit: '100', ...extra });
const wake = (p) => query('project.delivery_coordinator', { project_id: p.id });
const delivery = (d) => query('delivery.read', { delivery_id: d.id });
const board = (p) => query('board', { project_id: p.id });
const listen = (p, d, kind, status = 'open') =>
  wait(
    kind + ' decision',
    () => inbox(p),
    (v) => v.items.some((i) => i.delivery_id === d.id && i.kind === kind && i.status === status),
  ).then((v) =>
    v.items.find((i) => i.delivery_id === d.id && i.kind === kind && i.status === status),
  );
async function signed(p, branch, title) {
  if (!git(p.repo, 'branch', '--list', branch)) git(p.repo, 'branch', branch, 'main');
  const d = await call('delivery.create', {
    project_id: p.id,
    root: p.repo,
    branch,
    target_branch: 'main',
    title,
    writer: 'fixture-writer',
    reviewer: 'fixture',
    criteria: ['The answer should be 42. PRIVATE-END-TO-END contract.'],
  });
  const current = await call(
    'delivery.contract.accept',
    { delivery_id: d.id, version: 1 },
    d.revision,
  );
  assert.ok(current.contract?.accepted);
  return d;
}
async function writerFor(p, branch) {
  const w = await call('session.create', {
    project_id: p.id,
    runtime: 'fixture-writer',
    workspace: 'worktree',
    input: 'fixture-script\n' + JSON.stringify([{ say: 'Standing by.' }]),
  });
  await wait(
    'ordinary writer idle',
    () => board(p),
    (b) => b.session_turns.some((t) => t.session_id === w.id && t.state === 'completed'),
  );
  const folder = git(p.repo, 'worktree', 'list', '--porcelain')
    .split('\n')
    .map((l) => (l.startsWith('worktree ') ? l.slice(9) : ''))
    .find((l) => l && l !== p.repo);
  assert.ok(folder);
  git(folder, 'switch', '-q', branch);
  return { session: w, folder };
}
async function profile(p, name) {
  return call('delivery.coordinator.set', { project_id: p.id, name, delivery_ids: null });
}
async function bind(p) {
  const prior = await wake(p);
  check(
    'Runtime exposes a supported independent confirmation adapter: ' + p.name,
    prior.runtimes.includes('fixture-coordinator') && !prior.binding,
  );
  return call('delivery.coordinator.bind', { project_id: p.id, runtime: 'fixture-coordinator' });
}
const policy = async (p, on, revision = null, settings = {}) =>
  call(
    'delivery.coordinator.policy',
    {
      project_id: p.id,
      settings: on
        ? {
            expected_binding_generation: (await wake(p)).binding.generation,
            expected_scope_generation: (await inbox(p)).coordinator.scope_generation,
            expires_at: Date.now() + 3600000,
            max_turns_per_day: 1,
            min_interval_seconds: 5,
            ...settings,
          }
        : null,
    },
    revision,
  );
const persisted = (p, id) =>
  wait(
    'decision in persisted history',
    () => inbox(p),
    (v) => v.items.some((i) => i.id === id),
  ).then((x) => x.items.find((i) => i.id === id));
async function queueWrite(p, d, w) {
  const b = await board(p),
    session = b.sessions.find((s) => s.id === w.session.id);
  const verdict = {
    tool: {
      name: 'review_verdict',
      arguments: { verdict: 'fail', summary: 'The answer remains incorrect.' },
    },
  };
  const steps = [
    { write: { path: 'answer.txt', text: '41\n' } },
    { commit: 'Fixture writer submits 41\nfixture-script\n' + JSON.stringify([verdict]) },
  ];
  const turn = await call(
    'session.send',
    { session_id: session.id, input: 'fixture-script\n' + JSON.stringify(steps) },
    session.revision,
  );
  await wait(
    'writer really changes Files and commits',
    () => board(p),
    (b) => b.session_turns.some((t) => t.id === turn.id && t.state === 'completed'),
  );
  const head = git(w.folder, 'rev-parse', 'HEAD');
  check(
    'The independently authorized writer creates a real descendant without moving main',
    head !== p.base &&
      git(w.folder, 'show', head + ':answer.txt') === '41' &&
      git(p.repo, 'rev-parse', 'main') === p.base,
  );
  const v = await wait(
    'watch starts the assigned reviewer once',
    () => delivery(d),
    (v) =>
      v.reviews.length === 1 &&
      v.reviews[0].head_sha === head &&
      v.reviews[0].state === 'completed' &&
      v.reviews[0].verdicts.some((a) => a.verdict === 'fail'),
  );
  const jobs = await wait(
    'actual dispatch terminal receipt',
    () => query('project.delivery_dispatches', { project_id: p.id }),
    (rows) => rows.some((r) => r.review_id === v.reviews[0].id && r.state === 'completed'),
  );
  return {
    turn_id: turn.id,
    head,
    review_id: v.reviews[0].id,
    dispatch_id: jobs.find((r) => r.review_id === v.reviews[0].id).id,
  };
}
async function pageAll(p, limit) {
  const seen = [],
    cursors = [];
  let before;
  for (let n = 0; n < 50; n++) {
    const page = await inbox(p, {
      status: 'open',
      limit: String(limit),
      ...(before ? { before: String(before) } : {}),
    });
    seen.push(...page.items.map((x) => x.id));
    if (!page.has_more) {
      return { seen, cursors, last: page.next_cursor };
    }
    assert.ok(Number.isInteger(page.next_cursor) && !cursors.includes(page.next_cursor));
    before = page.next_cursor;
    cursors.push(before);
  }
  throw Error('Pagination did not end');
}
async function run() {
  const alpha = await project('Inbox Alpha'),
    beta = await project('Inbox Beta');
  const a = await signed(alpha, 'accepted-work', 'Alpha signed work'),
    b = await signed(beta, 'accepted-work', 'Beta distinct work');
  const writer = await writerFor(alpha, 'accepted-work');
  const ca = await profile(alpha, 'Alpha coordinator'),
    cb = await profile(beta, 'Beta coordinator');
  const ab = await bind(alpha),
    bb = await bind(beta);
  const da = await listen(alpha, a, 'choose_writer'),
    db = await listen(beta, b, 'choose_writer');
  check(
    'Independent coordinator profiles, exact source SHAs and project-owned sessions',
    ca.id !== cb.id &&
      ca.name !== cb.name &&
      ab.session_id !== bb.session_id &&
      da.head_sha === alpha.base &&
      da.target_sha === alpha.base &&
      da.contract_version === 1 &&
      da.project_id === alpha.id &&
      db.project_id === beta.id,
  );
  const denied = await submit(
    'delivery.inbox.done',
    { project_id: beta.id, decision_id: da.id },
    da.revision,
  );
  check(
    'Wrong project cannot close a decision and cannot list the other project',
    denied.status >= 400 &&
      (await inbox(beta)).items.every((i) => i.project_id === beta.id && i.id !== da.id) &&
      (await persisted(alpha, da.id)).status === 'open',
  );
  await call('delivery.inbox.read', { project_id: alpha.id, decision_id: da.id }, da.revision);
  await delay(600);
  const quiet = [await wake(alpha), await wake(beta)];
  check(
    'Named and bound profiles make zero coordinator turns by default',
    journal().length === 0 && quiet.every((w) => !w.policy?.enabled && w.batches.length === 0),
  );
  proof.initial = {
    alpha_project: alpha.id,
    beta_project: beta.id,
    coordinators: [ca.id, cb.id],
    session_ids: [ab.session_id, bb.session_id],
    alpha_decision: da.id,
    beta_decision: db.id,
    coordinator_sends: 0,
    cross_project_refusal: denied.error?.code ?? denied.error,
  };
  const floor = await trim();
  await stop();
  await boot();
  const reread = await persisted(alpha, da.id);
  check(
    'Marking read and pruning all earlier events preserves the original open decision and revision',
    reread.status === 'open' &&
      reread.read_at &&
      reread.revision === da.revision &&
      reread.source_id === da.source_id &&
      reread.head_sha === da.head_sha &&
      journal().length === 0,
  );
  proof.initial.pruned_through = floor;
  await windowFor(alpha);
  await openInbox();
  await showDecision(alpha, reread);
  proof.shots.push(await page.screenshot('open-after-prune'));
  const premature = await submit(
    'delivery.watch.arm',
    {
      delivery_id: a.id,
      handoff_id: 'no-accepted-handoff',
      contract_version: 1,
      expected_head: alpha.base,
      expected_target: alpha.base,
      expires_at: Date.now() + 3600000,
      decision_id: da.id,
      decision_revision: da.revision,
    },
    (await delivery(a)).delivery.revision,
  );
  check(
    'An unsigned handoff cannot be used to arm a watch or prematurely resolve the decision',
    premature.status >= 400 &&
      (await persisted(alpha, da.id)).status === 'open' &&
      !(await delivery(a)).watches?.length,
  );
  await sendHandoff(alpha, a, da, writer);
  const h = (
    await wait(
      'the precise writer accepts',
      () => delivery(a),
      (v) => v.handoffs?.[0]?.state === 'accepted',
    )
  ).handoffs[0];
  const used = await persisted(alpha, da.id),
    next = await listen(alpha, a, 'authorize_watch');
  check(
    'The first signed action records only its handoff; the accepted reply creates a separate open watch decision',
    used.status === 'done' &&
      used.resolved_by?.kind === 'handoff' &&
      used.resolved_by.id === h.id &&
      h.session_id === writer.session.id &&
      next.id !== da.id &&
      !(await delivery(a)).watches?.length,
  );
  await armWatch(alpha, a, next);
  const watch = (
    await wait(
      'watch receipt',
      () => delivery(a),
      (v) => v.watches?.[0]?.state === 'armed',
    )
  ).watches[0];
  const second = await persisted(alpha, next.id);
  check(
    'The second user action signs the same accepted handoff, contract and pair of SHA values',
    second.status === 'done' &&
      second.resolved_by?.kind === 'watch' &&
      second.resolved_by.id === watch.id &&
      watch.handoff_id === h.id &&
      watch.armed_source_sha === alpha.base &&
      watch.armed_target_sha === alpha.base &&
      used.resolved_by.command_id !== second.resolved_by.command_id,
  );
  await closeWindow();
  const work = await queueWrite(alpha, a, writer);
  const failed = await listen(alpha, a, 'review_failed');
  proof.chain = {
    delivery_id: a.id,
    writer_session_id: writer.session.id,
    writer_decision: da.id,
    handoff_id: h.id,
    watch_decision: next.id,
    watch_id: watch.id,
    writer_action: used.resolved_by,
    watch_action: second.resolved_by,
    ...work,
  };
  check(
    'A background review failure links back to the actual receipt after the window is closed',
    failed.review_id === work.review_id &&
      failed.delivery_id === a.id &&
      failed.status === 'open' &&
      journal().length === 0,
  );
  const count = 11,
    additional = [];
  for (let i = 0; i < count; i++)
    additional.push(await signed(alpha, 'additional-' + i, 'Unassigned task ' + i));
  const ready = await wait(
    'bounded feed has more than ten independent current decisions',
    () => inbox(alpha, { status: 'open' }),
    (v) => additional.every((d) => v.items.some((i) => i.delivery_id === d.id)),
  );
  const pages = await pageAll(alpha, 3);
  check(
    'Stable cursor pagination returns the same open decisions exactly once across multiple pages',
    pages.cursors.length >= 3 &&
      new Set(pages.seen).size === pages.seen.length &&
      pages.seen.join(' ') === ready.items.map((i) => i.id).join(' '),
  );
  proof.pagination = { count: pages.seen.length, pages: pages.cursors.length + 1 };
  const minute = Math.floor((Date.now() % 86400000) / 60000);
  const stalePolicy = await submit('delivery.coordinator.policy', {
    project_id: alpha.id,
    settings: {
      expected_binding_generation: ab.generation + 1,
      expected_scope_generation: ca.scope_generation,
      expires_at: Date.now() + 3600000,
      max_turns_per_day: 1,
      min_interval_seconds: 5,
    },
  });
  check(
    'A stale binding generation cannot authorize any wake',
    stalePolicy.status >= 400 && !(await wake(alpha)).policy && journal().length === 0,
  );
  const quietPolicy = await policy(alpha, true, null, {
    quiet_start_utc: (minute + 1438) % 1440,
    quiet_end_utc: (minute + 5) % 1440,
  });
  await delay(450);
  check(
    'An enabled policy remains silent within its UTC quiet window',
    (await wake(alpha)).wait_reason === 'quiet_hours' && journal().length === 0,
  );
  await policy(alpha, true, quietPolicy.revision);
  const ack = (
    await wait(
      'named coordinator explicitly acknowledges the frozen batch',
      () => wake(alpha),
      (x) => x.batches.some((b) => b.state === 'acknowledged'),
    )
  ).batches.find((b) => b.state === 'acknowledged');
  const actual = journal().filter((n) => n.session_id === ab.session_id);
  const items = (await inbox(alpha)).items;
  const one = actual[0];
  check(
    'One bounded native coordinator turn acknowledges only its own project decisions',
    actual.length === 1 &&
      ack.decision_ids.length > 0 &&
      ack.decision_ids.length <= 10 &&
      new Set(ack.decision_ids).size === ack.decision_ids.length &&
      ack.decision_ids.every((id) => items.some((d) => d.id === id && d.project_id === alpha.id)) &&
      !ack.decision_ids.includes(db.id) &&
      one.turn_id === ack.turn_id &&
      ack.session_id === ab.session_id &&
      ack.coordinator_id === ca.id &&
      one.decision_ids.join(' ') === ack.decision_ids.join(' '),
  );
  const storedTurn = dbread((db) =>
    JSON.parse(db.prepare('SELECT data FROM session_turns WHERE id=?').get(ack.turn_id).data),
  );
  check(
    'The immutable coordinator turn equals the bytes received by the adapter',
    storedTurn.origin === 'delivery_inbox' &&
      storedTurn.coordinator_batch_id === ack.id &&
      storedTurn.session_id === ab.session_id &&
      storedTurn.project_id === alpha.id &&
      createHash('sha256').update(storedTurn.input).digest('hex') === one.prompt_sha256,
  );
  check(
    'The restricted adapter received no project tools, writable roots, prompt secrets or cross-project facts',
    one.role === 'reviewer' &&
      one.root_count === 0 &&
      one.tools.length === 0 &&
      one.skills === 0 &&
      one.analysis &&
      one.isolated_empty_workspace &&
      !one.platform_tools &&
      one.extensions === 'none' &&
      one.read_only &&
      one.confirmation_only &&
      one.challenge_sha256 &&
      one.batch_hashes.includes(ack.batch_hash) &&
      !one.contains_private &&
      one.prompt_bytes <= 16000,
  );
  check(
    'Native delivery, explicit ACK and pending user decisions have independent evidence',
    ack.sent_at <= ack.delivered_at &&
      ack.delivered_at <= ack.acknowledged_at &&
      ack.decision_ids.every((id) => items.find((x) => x.id === id)?.status === 'open') &&
      journal().every((n) => n.session_id !== bb.session_id),
  );
  const pick = items.find((i) => ack.decision_ids.includes(i.id));
  await call('delivery.inbox.done', { project_id: alpha.id, decision_id: pick.id }, pick.revision);
  const done = await persisted(alpha, pick.id);
  check(
    'A separate direct user action alone closes the selected acknowledged decision',
    done.status === 'done' &&
      done.resolved_by?.kind === 'user' &&
      ack.decision_ids
        .filter((id) => id !== pick.id)
        .every((id) => items.find((i) => i.id === id)?.status === 'open'),
  );
  await stop();
  await boot();
  await delay(5400);
  const back = await wake(alpha);
  check(
    'Restart and a full interval leave the original acknowledgement intact and respect the daily limit',
    back.wait_reason === 'daily_limit' &&
      back.batches.filter((b) => b.state === 'acknowledged').length === 1 &&
      back.batches[0].id === ack.id &&
      journal().filter((n) => n.session_id === ab.session_id).length === 1 &&
      (await persisted(alpha, pick.id)).status === 'done',
  );
  proof.ack = {
    coordinator_id: ca.id,
    session_id: ab.session_id,
    batch_id: ack.id,
    turn_id: ack.turn_id,
    batch_hash: ack.batch_hash,
    decision_ids: ack.decision_ids,
    delivered_at: ack.delivered_at,
    acknowledged_at: ack.acknowledged_at,
    prompt_sha256: one.prompt_sha256,
    bytes: one.prompt_bytes,
    handled_separately: pick.id,
    total_native_sends: 1,
  };
  await windowFor(alpha);
  await openInbox();
  await showBatch(ack);
  proof.shots.push(await page.screenshot('batch-acknowledged'));
  await closeWindow();
  await policy(alpha, false, (await wake(alpha)).policy.revision);
  writeFileSync(crashfile, 'coordinator_native_send_before_receipt', { mode: 0o600 });
  const exited = once(child, 'exit');
  await policy(beta, true);
  const [code, signal] = await Promise.race([exited, delay(16000).then(() => [null, 'timeout'])]);
  assert.equal(signal, 'SIGKILL', 'real post-native failpoint');
  child = null;
  renameSync(crashfile, crashfile + '.used');
  await boot();
  await delay(5500);
  const lost = (
    await wait(
      'uncertain native delivery remains unknown',
      () => wake(beta),
      (r) => r.batches.some((b) => b.state === 'unknown'),
    )
  ).batches.find((b) => b.state === 'unknown');
  const attempts = journal().filter((n) => n.session_id === bb.session_id);
  check(
    'Actual post-send process crash recovers unknown without replay or accepting an uncommitted response',
    attempts.length === 1 &&
      attempts[0].turn_id === lost.turn_id &&
      lost.decision_ids.includes(db.id) &&
      !lost.acknowledged_at &&
      lost.coordinator_id === cb.id &&
      (await persisted(beta, db.id)).status === 'open',
  );
  await stop();
  await boot();
  await delay(1500);
  const end = await wake(beta);
  check(
    'Repeated restarts preserve both projects and the exact lost turn',
    end.batches.length === 1 &&
      end.batches[0].id === lost.id &&
      end.batches[0].state === 'unknown' &&
      journal().filter((n) => n.session_id === bb.session_id).length === 1 &&
      (await wake(alpha)).batches[0].state === 'acknowledged',
  );
  proof.unknown = {
    batch_id: lost.id,
    turn_id: lost.turn_id,
    session_id: bb.session_id,
    decision_id: db.id,
    reason: lost.reason,
    native_calls: 1,
    state: lost.state,
  };
  await windowFor(beta);
  await openInbox();
  await showBatch(lost);
  proof.shots.push(await page.screenshot('batch-unknown'));
}
async function openInbox() {
  if (
    await page.evaluate(
      "[...document.querySelectorAll('summary')].some((s) => s.textContent.trim() === '协调员收件箱' && s.getClientRects().length)",
    )
  )
    await page.click({ name: '协调员收件箱', exact: true });
  else {
    await page.click({ role: 'button', name: '添加到项目', exact: true });
    await page.click({ role: 'menuitem', name: '协调员收件箱', exact: true });
  }
  await page.waitFor(
    "!![...document.querySelectorAll('button')].find(b=>b.textContent==='刷新协调员收件箱')",
    'coordinator inbox opened',
    Date.now() + 12000,
  );
}
const articleSelector = (title) => 'article[aria-label=' + JSON.stringify(title) + ']';
async function showDecision(p, d) {
  const selector = JSON.stringify(articleSelector(d.title));
  await page.waitFor(
    '!![...document.querySelectorAll(' +
      selector +
      ')].find(a=>a.textContent.includes(' +
      JSON.stringify(d.id) +
      ') && a.textContent.includes(' +
      JSON.stringify(d.head_sha) +
      '))',
    'exact source decision and commit',
  );
  check(
    'Desktop renders the immutable decision with both source pointers in ' + p.name,
    await page.evaluate(
      '[...document.querySelectorAll(' +
        selector +
        ')].some(a=>a.textContent.includes(' +
        JSON.stringify(d.target_sha) +
        ') && a.textContent.includes(' +
        JSON.stringify(d.source_id) +
        '))',
    ),
  );
}
async function sendHandoff(p, d, decision, writer) {
  await page.click(button('预览写手交接'));
  await page.click({ role: 'combobox', name: '接收会话', exact: true });
  await page.click({ role: 'option', name: writer.session.id, exact: false });
  check(
    'Writer selection leaves the request pending until explicit authorization',
    !(await delivery(d)).handoffs?.length && (await persisted(p, decision.id)).status === 'open',
  );
  await page.click(button('发送只读交接'));
}
async function armWatch(p, d, decision) {
  await page.click(button('刷新协调员收件箱'));
  await showDecision(p, decision);
  await page.click(button('预览提交监听'));
  const row = JSON.stringify(articleSelector(decision.title));
  await page.waitFor(
    '[...document.querySelectorAll(' +
      row +
      ')].some(a=>a.textContent.includes(' +
      JSON.stringify(decision.handoff_id) +
      '))',
    'exact accepted handoff in preview',
  );
  check(
    'Opening the watch preview neither arms the watch nor closes the decision',
    !(await delivery(d)).watches?.length && (await persisted(p, decision.id)).status === 'open',
  );
  await page.click(button('授权下一次提交外审'));
}
async function showBatch(b) {
  const row = JSON.stringify(articleSelector(b.id));
  await page.waitFor('!!document.querySelector(' + row + ')', 'original coordinator receipt');
  const summary = await page.evaluate(
    'document.querySelector(' + row + ').querySelector("summary").textContent',
  );
  await page.click({ name: summary, exact: true });
  const visible = await page.evaluate('document.querySelector(' + row + ').innerText');
  const hover = await page.evaluate(
    '[...document.querySelector(' + row + ').querySelectorAll("[title]")].map((e) => e.title)',
  );
  check(
    'The desktop shows the ' +
      b.state +
      ' batch hash and original turn as short digests with the exact values on hover, and the decision IDs',
    [b.turn_id, b.batch_hash].every(
      (value) => visible.includes(value.slice(0, 8)) && hover.includes(value),
    ) && b.decision_ids.every((id) => visible.includes(id)),
  );
}
try {
  if (!app) assert.ok((await checkDesktopBuild(root)).fresh, 'Rebuild the current desktop bundle');
  await boot();
  await run();
  proof.passed = true;
} catch (e) {
  proof.passed = false;
  proof.errors.push(e.message);
  console.error(e);
} finally {
  await closeWindow().catch((e) => proof.errors.push(e.message));
  await stop().catch((e) => proof.errors.push(e.message));
  writeFileSync(path.join(out, 'inbox-result.json'), JSON.stringify(proof, null, 2) + '\n');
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
