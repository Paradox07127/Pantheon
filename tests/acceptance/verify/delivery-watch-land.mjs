// Explicitly land a successful watch scenario in its original acceptance repository.
// The read-only confirmation and the commit watch never grant this later authorization.
import assert from 'node:assert/strict';
import { execFile, fork, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { command, USER_PRINCIPAL_ID } from '@pantheon/protocol';
const [dir, work, app] = process.argv.slice(2).map((x) => path.resolve(x));
const out = path.join(dir, 'watch-landing.json');
assert.ok(!existsSync(out), 'An existing landing receipt must be preserved.');
const root = fileURLToPath(new URL('../../../', import.meta.url));
assert.equal(path.dirname(work), path.join(root, 'node_modules/.cache'));
assert.ok(path.basename(work).startsWith('watch-e2e-'));
const initial = JSON.parse(readFileSync(path.join(dir, 'watch-result.json')));
const normal = initial.scenarios.find((s) => s.scope === 'normal');
assert.ok(initial.passed && normal.review_id);
const data = path.join(work, 'state'),
  res = app && path.join(app, 'Contents/Resources'),
  node = res ? path.join(res, 'node/bin/node') : process.execPath;
const cli = res ? path.join(res, 'cli/dist/index.js') : path.join(root, 'apps/cli/dist/index.js');
const env = {
  HOME: path.join(work, 'home'),
  PATH: path.dirname(node) + ':/usr/bin:/bin',
  PANTHEON_DATA_DIR: data,
  PANTHEON_ALLOW_FIXTURE: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  NO_PROXY: '127.0.0.1,localhost',
};
const service = fork(
  fileURLToPath(new URL('../lib/delivery-watch-service.mjs', import.meta.url)),
  [work, ...(res ? [res] : [])],
  { env, execPath: node, cwd: root, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
);
const proof = {
  separate_user_landing_authorization: true,
  provider_calls: 0,
  watch_id: normal.watch_id,
  dispatch_id: normal.dispatch_id,
  review_id: normal.review_id,
  delivery_id: normal.delivery_id,
  checks: [],
};
function check(what, ok) {
  proof.checks.push({ what, ok: Boolean(ok) });
  assert.ok(ok, what);
}
try {
  const [da] = await Promise.race([
    once(service, 'message'),
    once(service, 'exit').then(([code]) => {
      throw Error('Isolated service failed to start ' + code);
    }),
  ]);
  const get = async (method, args) => {
    const resp = await fetch(da.url + '/v1/' + method + '?' + new URLSearchParams(args), {
      headers: { Authorization: 'Bearer ' + da.token },
    });
    assert.equal(resp.status, 200, method);
    return resp.json();
  };
  const view = () => get('delivery.read', { delivery_id: normal.delivery_id });
  const before = await view(),
    repo = before.delivery.root;
  assert.equal(path.dirname(repo), work);
  const git = (...args) =>
    execFileSync('/usr/bin/git', args, { env, cwd: repo, encoding: 'utf8' }).trim();
  check(
    'Watch approval left the target untouched, with a single passing review before landing',
    before.stage === 'blocked' &&
      before.reason === 'no_gate_commands' &&
      before.reviews.length === 1 &&
      before.reviews[0].id === normal.review_id &&
      git('rev-parse', 'main') === normal.base,
  );
  const project = (await get('board', { project_id: normal.project_id })).projects.find(
    (x) => x.id === normal.project_id,
  );
  const code =
    "const assert=require('node:assert/strict'); const fs=require('node:fs'); assert.equal(fs.readFileSync('answer.txt','utf8').trim(),'42');";
  const body = command(
    USER_PRINCIPAL_ID,
    'project.gate.set',
    {
      project_id: normal.project_id,
      root: repo,
      commands: [{ name: 'Verify committed answer', argv: [node, '-e', code] }],
    },
    project.revision,
  );
  const resp = await fetch(da.url + '/v1/commands', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + da.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(resp.status, 200, 'configure deterministic gate');
  const authorized = await view();
  check(
    'Configuring the gate made the same passing review eligible for user-authorized landing',
    authorized.stage === 'land' && authorized.review_id === normal.review_id,
  );
  const run = await promisify(execFile)(node, [cli, 'land', '--delivery', normal.delivery_id], {
    env,
    cwd: repo,
    timeout: 80000,
  });
  const after = await view(),
    landing = after.landings[0],
    target = git('rev-parse', 'main');
  const row = await get('project.landing.read', { landing_id: landing.id });
  check(
    'Explicit land cites the exact watched review, signed version and source commit',
    run.stdout.includes('landed') &&
      landing.state === 'landed' &&
      landing.review_id === normal.review_id &&
      row.source_head_sha === normal.writer.head &&
      row.delivery_contract_version === 1,
  );
  check(
    'Registered Node gate ran successfully against the committed file and main matches its landing receipt',
    landing.gate_results.length === 1 &&
      landing.gate_results[0].name === 'Verify committed answer' &&
      landing.gate_results[0].exit_code === 0 &&
      landing.to_sha === target &&
      git('show', 'main:answer.txt').trim() === '42',
  );
  const updates = (await get('needs_you.list', { project_id: normal.project_id })).items.filter(
    (i) => i.delivery_id === normal.delivery_id && i.kind === 'delivery_attention',
  );
  check(
    'The same delivery now has one landed attention item; no review was repeated',
    updates.length === 1 &&
      updates[0].delivery_attention === 'landed' &&
      after.reviews.length === 1 &&
      after.reviews[0].id === normal.review_id &&
      after.watches.find((w) => w.id === normal.watch_id)?.review_id === normal.review_id,
  );
  Object.assign(proof, {
    passed: true,
    source_sha: normal.writer.head,
    target_before: normal.base,
    target_after: target,
    landing_id: landing.id,
    retained_review_count: after.reviews.length,
    attention_id: updates[0].source.id,
    attention: 'landed',
    gate: landing.gate_results.map((g) => ({
      name: g.name,
      exit_code: g.exit_code,
      duration_ms: g.duration_ms,
    })),
    cli_output: run.stdout.trim(),
  });
} catch (e) {
  proof.passed = false;
  proof.error = e.message;
  process.exitCode = 1;
} finally {
  const ended = once(service, 'exit');
  service.send('stop');
  await ended;
  writeFileSync(out, JSON.stringify(proof, null, 2) + '\n');
  console.log(JSON.stringify(proof));
}
