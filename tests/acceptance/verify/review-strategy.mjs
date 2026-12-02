// Full trial using the real Electron application and daemon.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { hash } from '@pantheon/domain';
import { command, USER_PRINCIPAL_ID } from '@pantheon/protocol';
import { launchDesktopApp, checkDesktopBuild, projectShown } from '../lib/desktop-app.mjs';
import { connect } from '../lib/cdp.mjs';
import { fixtureOperator } from '../lib/review-strategy-operator.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const opt = (k) => {
  const i = process.argv.indexOf(k);
  return i < 0 ? null : path.resolve(process.argv[i + 1]);
};
const out = opt('--out'),
  app = opt('--app');
assert.ok(out);
mkdirSync(out, { recursive: true });
assert.ok(!existsSync(path.join(out, 'strategy-result.json')));
const cache = path.join(root, 'node_modules/.cache');
mkdirSync(cache, { recursive: true });
const workspace = mkdtempSync(path.join(cache, 'strategy-e2e-')),
  repo = path.join(workspace, 'repo'),
  state = path.join(workspace, 'state'),
  home = path.join(workspace, 'home'),
  branch = 'correct-answer',
  work = path.join(workspace, 'writer'),
  operatorDir = path.join(workspace, 'operator');
for (const dir of [repo, state, home, operatorDir]) mkdirSync(dir);
mkdirSync(path.join(workspace, 'config'));
writeFileSync(
  path.join(workspace, 'config', 'config.json'),
  JSON.stringify({ version: 1, model_families: { fixture: 'fixture' } }),
  { mode: 0o600 },
);
const provider = fixtureOperator(operatorDir, repo),
  res = app && path.join(app, 'Contents/Resources'),
  node = res ? path.join(res, 'node/bin/node') : process.execPath;
const env = {
  HOME: home,
  PATH: path.dirname(node) + ':/usr/bin:/bin',
  PANTHEON_DATA_DIR: state,
  PANTHEON_ALLOW_FIXTURE: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  NO_PROXY: '127.0.0.1,localhost',
  ...provider.env,
};
Object.assign(process.env, env);
const proof = {
  fixture_only: true,
  live_provider_calls: 0,
  project: 'Review strategy verification',
  packaged: !!app,
  daemon_pids: [],
  checks: [],
  reviews: [],
  shots: [],
  errors: [],
};
function check(name, ok) {
  proof.checks.push({ name, ok: !!ok });
  assert.ok(ok, name);
}
const dbpath = path.join(state, 'control.sqlite');
function dbread(f) {
  const db = new DatabaseSync(dbpath, { readOnly: true });
  try {
    return f(db);
  } finally {
    db.close();
  }
}
const row = (table, id) =>
  dbread((d) => JSON.parse(d.prepare('SELECT data FROM ' + table + ' WHERE id=?').get(id).data));
const git = (cwd, ...args) =>
  execFileSync(
    '/usr/bin/git',
    ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, env, encoding: 'utf8' },
  ).trim();
const wait = async (text, read, ok, ms = 40000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await read();
    if (ok(value)) return value;
    await delay(170);
  }
  throw Error('Timed out waiting for ' + text);
};
let worker, da, gui, page, project, delivery, base, experiment;
const safeGet = async (name, args) => {
  const r = await fetch(da.url + '/v1/' + name + '?' + new URLSearchParams(args), {
    headers: { Authorization: 'Bearer ' + da.token },
  });
  if (!r.ok) throw Error(name + ' ' + r.status);
  return r.json();
};
const submit = async (name, input, rev = null) => {
  const r = await fetch(da.url + '/v1/commands', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + da.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(command(USER_PRINCIPAL_ID, name, input, rev)),
  });
  return { status: r.status, ...(await r.json()) };
};
const call = async (...args) => {
  const r = await submit(...args);
  if (r.status !== 200)
    throw Error(
      args[0] +
        ' ' +
        (r.error?.code ?? r.error ?? r.status) +
        ' ' +
        (r.message ?? r.error?.message ?? ''),
    );
  return r.receipt;
};
const view = () => safeGet('delivery.read', { delivery_id: delivery.id }),
  evidence = () => safeGet('project.review_strategy_evidence', { project_id: project.id });
async function boot() {
  const fd = openSync(path.join(workspace, 'daemon.log'), 'a', 0o600);
  worker = fork(
    fileURLToPath(new URL('../lib/review-strategy-service.mjs', import.meta.url)),
    [workspace, ...(res ? [res] : [])],
    { env, execPath: node, cwd: root, stdio: ['ignore', fd, fd, 'ipc'] },
  );
  closeSync(fd);
  da = await Promise.race([
    once(worker, 'message').then(([m]) => m),
    once(worker, 'exit').then(([code]) => {
      throw Error('Isolated service failed to boot ' + code);
    }),
  ]);
  proof.daemon_pids.push(worker.pid);
}
async function stop() {
  if (!worker) return;
  const child = worker;
  worker = null;
  const ended = once(child, 'exit');
  child.send('stop');
  assert.equal((await ended)[0], 0);
}
const button = (name) => ({ role: 'button', name, exact: true });
async function window() {
  gui = await launchDesktopApp({
    repoRoot: root,
    dataDir: state,
    deadline: Date.now() + 45000,
    executable: app && path.join(app, 'Contents/MacOS/Pantheon'),
  });
  page = await connect(gui.port, Date.now() + 180000, { evidenceDir: out });
  await page.waitFor(
    "Boolean(document.querySelector('button[aria-label=切换项目]')||document.querySelector('nav[aria-label=项目]'))",
    'project selection',
  );
  if (
    await page.evaluate(
      "!!document.querySelector('button[aria-label=切换项目]') && !document.querySelector('button[aria-label=切换项目]').textContent.includes(" +
        JSON.stringify(proof.project) +
        ')',
    )
  ) {
    await page.click(button('切换项目'));
    await page.click({ role: 'menuitemradio', name: proof.project, exact: false });
  }
  await page.waitFor(projectShown(proof.project), 'the correct project');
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
  const w = gui;
  gui = null;
  assert.ok((await w.stop()).stopped);
}
const gitmsg = (answer) =>
  'Fixture writer changes the answer to ' +
  answer +
  '\nfixture-script\n' +
  JSON.stringify([
    {
      tool: {
        name: 'review_finding',
        arguments: {
          location: 'answer.txt:1',
          quote: String(answer),
          evidence: 'The expected answer is 42',
          impact: 'Incorrect arithmetic result',
          blocking: true,
          reproduction: 'Read answer.txt',
        },
      },
    },
    {
      tool: {
        name: 'review_verdict',
        arguments: { verdict: 'fail', summary: 'Expected answer is 42' },
      },
    },
  ]);
async function review(answer, label) {
  writeFileSync(path.join(work, 'answer.txt'), answer + '\n');
  git(work, 'commit', '-qam', gitmsg(answer));
  const head = git(work, 'rev-parse', 'HEAD');
  const v = await view();
  assert.equal(v.head_sha, head);
  assert.ok(v.can_review, label + ': review eligible');
  const job = await call('delivery.dispatch.queue', {
    delivery_id: delivery.id,
    contract_version: 1,
    base_sha: base,
    head_sha: head,
  });
  const reached = await wait(label + ' actual reviewer result', view, (x) =>
    x.reviews.some((r) => r.head_sha === head && r.state === 'completed'),
  );
  await wait(
    label + ' durable dispatch receipt',
    () => safeGet('project.delivery_dispatches', { project_id: project.id }),
    (jobs) => jobs.some((j) => j.id === job.id && j.state === 'completed'),
  );
  const summary = reached.reviews.find((r) => r.head_sha === head),
    actual = row('reviews', summary.id);
  const native = readFileSync(path.join(workspace, 'reviewer-inputs.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  const turns = dbread((d) =>
    d
      .prepare(
        "SELECT data FROM session_turns WHERE data->>'$.session_id' IN (SELECT id FROM sessions WHERE data->>'$.review_id'=?)",
      )
      .all(actual.id)
      .map((x) => JSON.parse(x.data)),
  );
  const send = native.find((e) => turns.some((t) => t.id === e.turn_id)),
    turn = turns.find((t) => t.id === send?.turn_id);
  check(
    label + ' produced one read-only native reviewer turn and a real blocking finding',
    !!send &&
      turns.length === 1 &&
      send.read_only &&
      actual.findings.some((f) => f.status === 'open' && f.blocking) &&
      summary.verdicts.some((v) => v.verdict === 'fail'),
  );
  const out = {
    label,
    review_id: summary.id,
    dispatch_id: job.id,
    head,
    turn_id: turn.id,
    actual_prompt_sha256: send.raw_sha256,
    actual_prompt_canonical_sha256: send.canonical_sha256,
    native_bytes: send.bytes,
    native_prior: send.has_prior,
    previous_id_in_native_prompt: send.previous_id,
    recorded_dispatch_hash: turn.dispatched_prompt_hash ?? null,
    workflow_experiment: actual.workflow_experiment ?? null,
    workflow_strategy: actual.workflow_strategy ?? null,
  };
  proof.reviews.push(out);
  return out;
}
async function experimentForTreatment() {
  for (let i = 0; i < 32; i++) {
    const ex = await call('review_experiment.start', {
      project_id: project.id,
      label: 'Signed fixture evidence',
    });
    if (parseInt(hash([ex.id, delivery.id, 1])[0], 16) >= 8) {
      proof.unexposed_test_experiments = i;
      return ex;
    }
    await call('review_experiment.stop', { experiment_id: ex.id }, ex.revision);
  }
  throw Error('Could not select a treatment assignment for fixture coverage');
}
const field = (name) => ({ name, exact: true });
async function openStrategyPanel() {
  const label = '复审策略';
  if (!(await page.evaluate("!!document.querySelector('section[aria-label=复审策略]')")))
    if (
      await page.evaluate(
        "[...document.querySelectorAll('summary')].some((s) => s.textContent.trim() === '工作流实验' && s.getClientRects().length)",
      )
    )
      await page.click({ name: '工作流实验', exact: true });
    else {
      await page.click({ role: 'button', name: '添加到项目', exact: true });
      await page.click({ role: 'menuitem', name: '复审实验', exact: true });
    }
  await page.waitFor(
    '!!document.querySelector(\'section[aria-label="' + label + '"]\')',
    'the strategy policy panel',
  );
}
const currentAdoption = (v) => v.adoptions?.[0];
async function setup() {
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Fixture writer');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  writeFileSync(path.join(repo, 'answer.txt'), '0\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'Initial fixture answer');
  git(repo, 'worktree', 'add', '-qb', branch, work, 'main');
  base = git(repo, 'rev-parse', 'main');
  project = await call('project.open', { name: proof.project, roots: [repo] });
  await call(
    'project.sessionDefaults.set',
    {
      project_id: project.id,
      runtime: 'fixture-writer',
      permission_mode: 'ask',
      reviewer: { runtime: 'fixture', model: 'fixture', effort: 'high' },
    },
    project.revision,
  );
  delivery = await call('delivery.create', {
    project_id: project.id,
    root: repo,
    branch,
    target_branch: 'main',
    title: 'Evidence-bound review strategy',
    writer: 'fixture-writer',
    reviewer: 'fixture',
    criteria: ['Correct the answer to 42.'],
  });
  await window();
  await page.click(button('签收此版本'));
  await wait('signed version', view, (v) => v.delivery.contract?.accepted);
  proof.project_id = project.id;
  proof.delivery_id = delivery.id;
  proof.base = base;
}
async function verifySignature(source, mapping, id) {
  await page.click({ role: 'combobox', name: '来源审查 ID', exact: true });
  await page.click({ role: 'option', name: source.review_id, exact: false });
  await page.fill({ role: 'textbox', name: 'RSI 候选 ID', exact: true }, id);
  await page.click(button('验证评估证据'));
  const v = await wait('verified evaluation evidence', evidence, (x) =>
    x.evidence.some((e) => e.candidate_id === id),
  );
  return v.evidence.find((e) => e.candidate_id === id);
}
async function adoptUI(item, max) {
  await page.click(button('预览有限采用'));
  await page.click(field('最多采用次数'));
  for (let count = 1; count < max; count++) await page.press('ArrowUp');
  assert.equal(await page.evaluate('document.activeElement.value'), String(max));
  await page.click(button('确认有限采用'));
  const v = await wait('new limited adoption', evidence, (x) =>
    x.adoptions?.some(
      (a) => a.evidence_id === item.id && a.status === 'active' && a.max_uses === max,
    ),
  );
  return v.adoptions.find((a) => a.evidence_id === item.id && a.status === 'active');
}
async function run() {
  await setup();
  const first = await review(41, 'ordinary first rejection');
  check(
    'Ordinary baseline includes no experiment or prior findings',
    !first.native_prior && first.workflow_experiment === null && first.workflow_strategy === null,
  );
  experiment = await experimentForTreatment();
  const trial = await review(40, 'experiment actual treatment');
  check(
    'The treatment prompt passed to FixtureAdapter names its exact preceding signed review',
    trial.workflow_experiment.arm === 'prior_findings' &&
      trial.previous_id_in_native_prompt === first.review_id &&
      trial.native_prior,
  );
  await call('review_experiment.stop', { experiment_id: experiment.id }, experiment.revision);
  await openStrategyPanel();
  await page.click({ role: 'checkbox', name: provider.checker, exact: true });
  await page.click(button('连接 RSI 项目'));
  const mapped = await wait(
    'read-only registry binding',
    evidence,
    (v) => v.mapping?.external_project === provider.external,
  );
  const source = mapped.sources.find((s) => s.review_id === trial.review_id),
    m = mapped.mapping;
  assert.ok(
    source,
    'A signed treatment with actual native provenance was projected for verification',
  );
  check(
    'Scope comes from the operator registry and pins exact project, root and required check',
    m.project_id === project.id &&
      m.root === repo &&
      m.required_checks.join(' ') === [provider.checker].join(' ') &&
      /^[a-f0-9]{64}$/.test(m.checks_hash),
  );
  check(
    'Prepared and dispatched prompt evidence resolves to the actual transport and reviewed contracts',
    source.delivery_id === delivery.id &&
      source.previous_review_id === first.review_id &&
      source.range.head === trial.head &&
      source.effort === 'high' &&
      source.model === 'fixture' &&
      source.adapter_version === '1' &&
      source.dispatched_prompt_hash === trial.recorded_dispatch_hash &&
      trial.actual_prompt_sha256 === source.dispatched_prompt_hash,
  );
  proof.source = {
    review_id: source.review_id,
    range: source.range,
    previous_review_id: source.previous_review_id,
    contract_version: source.contract_version,
    contract_hash: source.contract_hash,
    source_hash: source.source_hash,
    prepared_prompt_hash: source.prepared_prompt_hash,
    dispatched_prompt_hash: source.dispatched_prompt_hash,
    implementation_hash: source.implementation_hash,
    scope_hash: m.checks_hash,
    adapter_version: source.adapter_version,
    model: source.model,
    effort: source.effort,
  };
  const bad = 'fixture-wrong-source',
    good = 'fixture-approved';
  provider.issue(source, m, bad, { source_hash: '0'.repeat(64) });
  provider.issue(source, m, 'fixture-wrong-signer', {}, true);
  provider.issue(source, m, good);
  const original = provider.digestFiles();
  const wrong = await submit(
    'review_strategy.verify',
    { project_id: project.id, review_id: trial.review_id, candidate_id: bad },
    m.revision,
  );
  const invalid = (await evidence()).evidence.find((e) => e.candidate_id === bad);
  check(
    'A signed receipt bound to a different source hash cannot qualify or create an adoption',
    (wrong.status !== 200 || !invalid?.eligible) && !(await evidence()).adoptions?.length,
  );
  proof.wrong_evidence = {
    status: wrong.status,
    code: wrong.error?.code ?? wrong.error ?? invalid?.reason ?? null,
  };
  const forged = await submit(
    'review_strategy.verify',
    { project_id: project.id, review_id: trial.review_id, candidate_id: 'fixture-wrong-signer' },
    m.revision,
  );
  check(
    'A valid-looking receipt signed with another operator key is rejected',
    forged.status !== 200 &&
      !(await evidence()).evidence.some((e) => e.candidate_id === 'fixture-wrong-signer'),
  );
  proof.wrong_signer = { status: forged.status, code: forged.error?.code ?? forged.error ?? null };
  const eligible = await verifySignature(source, m, good);
  check(
    'Exact signed source, pinned checker, distinct dev pairs and bounded costs qualify only the fixture claim',
    eligible.eligible &&
      eligible.source_hash === source.source_hash &&
      eligible.pairs.length === 3 &&
      new Set(eligible.pairs.map((p) => p.case_id)).size === 3 &&
      eligible.pairs.every((p) => p.split === 'dev' && p.cost_within_limit === true),
  );
  await page.click({ name: '查看签名证据与配对用例', exact: true });
  await page.waitFor(
    "document.body.innerText.includes('source-receipt') && document.body.innerText.includes('case-edge')",
    'signed source and paired cases visible',
  );
  check(
    'The populated desktop shows the external source receipt with paired case identifiers',
    await page.evaluate("document.body.innerText.includes('case-normal')"),
  );
  proof.shots.push(await page.screenshot('verified-source'));
  const adopted = await adoptUI(eligible, 2);
  check(
    'The direct user authorized a finite project adoption',
    adopted.project_id === project.id &&
      adopted.root === repo &&
      adopted.max_uses === 2 &&
      adopted.used_count === 0,
  );
  const active = await review(39, 'locally adopted production review');
  const a = currentAdoption(await evidence());
  check(
    'One genuine follow-up consumes one use and sends the selected findings from the exact prior review',
    a.id === adopted.id &&
      a.used_count === 1 &&
      a.max_uses === 2 &&
      active.workflow_strategy?.adoption_id === a.id &&
      active.workflow_experiment === null &&
      active.native_prior &&
      active.previous_id_in_native_prompt === trial.review_id &&
      active.actual_prompt_sha256 === active.recorded_dispatch_hash &&
      active.workflow_strategy.state === 'applied' &&
      active.workflow_strategy.dispatched_prompt_hash === active.actual_prompt_sha256,
  );
  proof.adoption = {
    id: a.id,
    evidence_id: eligible.id,
    candidate_id: good,
    used_before_rollback: a.used_count,
    max_uses: a.max_uses,
    expires_at: a.expires_at,
  };
  proof.shots.push(await page.screenshot('limited-adoption'));
  assert.deepEqual(provider.digestFiles(), original);
  provider.offline();
  try {
    const unavailable = await evidence();
    check(
      'External read source is unavailable while the local adoption still has remaining capacity',
      unavailable.provider_status === 'unavailable' &&
        currentAdoption(unavailable).used_count === 1,
    );
    await page.click(button('撤回此策略'));
    const revoked = currentAdoption(
      await wait(
        'explicit local rollback',
        evidence,
        (v) => currentAdoption(v)?.id === a.id && currentAdoption(v).status === 'revoked',
      ),
    );
    check(
      'The local rollback was saved without any evaluator mutation',
      revoked.used_count === 1 && revoked.max_uses === 2,
    );
    proof.adoption.status_after_rollback = revoked.status;
    await closeWindow();
    await stop();
    await boot();
    const normal = await review(38, 'ordinary after offline rollback and process restart');
    check(
      'The next eligible re-review uses the ordinary production prompt after rollback',
      !normal.native_prior &&
        normal.previous_id_in_native_prompt === null &&
        normal.workflow_strategy === null &&
        normal.workflow_experiment === null,
    );
    const history = await evidence(),
      archived = currentAdoption(history);
    check(
      'Restart retained the same frozen evidence, policy and exact prior treatment review',
      archived.id === a.id &&
        archived.status === 'revoked' &&
        archived.used_count === 1 &&
        history.evidence.find((e) => e.id === eligible.id)?.attestation_hash ===
          eligible.attestation_hash &&
        row('reviews', active.review_id).workflow_strategy.adoption_id === a.id &&
        git(repo, 'rev-parse', 'main') === base,
    );
    await window();
    await openStrategyPanel();
    await page.waitFor(
      `Boolean([...document.querySelectorAll('section[aria-label]')].find(n=>n.getAttribute('aria-label')===${JSON.stringify(a.id)} && n.innerText.includes('已撤回，恢复普通复审')))`,
      'reopened desktop shows the exact revoked adoption',
    );
    check('The reopened desktop shows the actual rollback and permission record', true);
    proof.shots.push(await page.screenshot('rollback-history'));
  } finally {
    provider.online();
  }
  const priorAfterRollback = await review(
    34,
    'ordinary after provider restoration, without new user authorization',
  );
  check(
    'Restoring the verified evaluator alone cannot revive the revoked adoption',
    (await evidence()).provider_status === 'ready' &&
      priorAfterRollback.workflow_strategy === null &&
      !priorAfterRollback.native_prior,
  );

  const second = await call(
    'review_strategy.adopt',
    {
      project_id: project.id,
      evidence_id: eligible.id,
      max_uses: 1,
      expires_at: Date.now() + 3600000,
    },
    eligible.revision,
  );
  const one = await review(37, 'fresh one-use authorization'),
    over = await review(36, 'ordinary after the one-use limit');
  const exhausted = (await evidence()).adoptions.find((x) => x.id === second.id);
  check(
    'A new one-use permission applies exactly once and the next eligible review remains ordinary',
    one.workflow_strategy?.adoption_id === second.id &&
      one.previous_id_in_native_prompt === priorAfterRollback.review_id &&
      one.native_prior &&
      exhausted.status === 'exhausted' &&
      exhausted.used_count === 1 &&
      over.workflow_strategy === null &&
      !over.native_prior,
  );
  proof.hard_cap = {
    adoption_id: second.id,
    max_uses: 1,
    used: exhausted.used_count,
    last_applied_review_id: one.review_id,
    next_ordinary_review_id: over.review_id,
  };
  check(
    'Registry, public key and every signed upstream fixture file kept their original bytes',
    JSON.stringify(provider.digestFiles()) === JSON.stringify(original),
  );
  proof.external_readonly = {
    unchanged_files: Object.keys(original).length,
    registered_project: provider.external,
    mode: 'operator-provisioned signed local fixture',
    external_writes: 0,
    live_model_evaluations: 0,
  };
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
  writeFileSync(path.join(out, 'strategy-result.json'), JSON.stringify(proof, null, 2) + '\n');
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
