import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { open } from '../page.mjs';

const { run, page, query, call, errors, poll, newProject } = await open(process.argv[2], {
  ms: 140000,
});
const proof = { id: 'project.delivery-handoff', checks: [], errors: [] };
const check = (what, ok) => {
  proof.checks.push({ what, ok: Boolean(ok) });
  if (!ok) throw new Error(what);
};
const until = async (name, fetch, pred, ms = 30000) => {
  const match = await poll(async () => {
    const value = await fetch();
    return pred(value) ? value : null;
  }, ms);
  if (!match) throw new Error('Timed out: ' + name);
  return match;
};
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    encoding: 'utf8',
  }).trim();
const button = (name) => ({ role: 'button', name, exact: true });
const script = (steps) => 'fixture-script\n' + JSON.stringify(steps);
const project = await newProject('handoff-verification-' + Date.now(), {
  'README.md': '# Exact writer confirmation\n',
  'answer.txt': '0\n',
  'verify.mjs':
    "import fs from 'node:fs';import assert from 'node:assert/strict';assert.equal(fs.readFileSync('answer.txt','utf8').trim(),'42');\n",
});
const { project_id, repo } = project;
const board = () => query('board', { project_id });
const base = git(repo, 'rev-parse', 'main'),
  branch = 'handoff-answer';
await call(
  'project.gate.set',
  {
    project_id,
    root: repo,
    commands: [
      {
        name: 'verify answer',
        argv: [process.env.PANTHEON_TEST_NODE || process.execPath, 'verify.mjs'],
      },
    ],
  },
  (await board()).projects.find((p) => p.id === project_id).revision,
);
const writer = await call('session.create', {
  project_id,
  runtime: 'fixture-writer',
  workspace: 'worktree',
  input: script([{ say: 'Ready for a separately authorized task.' }]),
});
const writerTurn = (b) => b.session_turns.filter((t) => t.session_id === writer.id);
const idle = async () =>
  until(
    'ordinary writer to finish its turn',
    board,
    (b) =>
      writerTurn(b).length &&
      writerTurn(b).every((t) => t.state !== 'running' && t.state !== 'queued'),
  );
await idle();
const worktrees = git(repo, 'worktree', 'list', '--porcelain')
  .split('\n')
  .filter((l) => l.startsWith('worktree '))
  .map((l) => l.slice(9))
  .filter((dir) => dir !== repo);
check('An ordinary writer has its own linked worktree', worktrees.length === 1);
const work = worktrees[0];
git(work, 'switch', '-qc', branch);
const d = await call('delivery.create', {
  project_id,
  root: repo,
  branch,
  target_branch: 'main',
  title: 'Confirm the answer',
  writer: 'fixture-writer',
  reviewer: 'fixture',
  criteria: ['The delivered answer is 42.'],
});
const read = () => query('delivery.read', { delivery_id: d.id });
const latest = async () => (await read()).handoffs?.[0];
const candidates = () => query('delivery.handoff.candidates', { delivery_id: d.id });
const refresh = async (sha) => {
  await page.click(button('刷新交付'));
  await page.waitFor(
    `Array.from(document.querySelectorAll('code[title]')).some(n=>n.title===${JSON.stringify(sha)})`,
    'the exact current commit in the delivery view',
  );
};
const offer = async () => {
  const previous = (await latest())?.id;
  await page.click(button('选择原生写手会话'));
  await page.click({ role: 'combobox', name: '接收会话', exact: true });
  const option = { role: 'option', name: writer.id, exact: false };
  await page.click(option);
  await page.waitFor(
    `[...document.querySelectorAll('[title]')].some((n) => n.title === ${JSON.stringify(work)})`,
    'exact receiver worktree on hover in the authorization preview',
  );
  await page.click(button('发送只读交接'));
  return until('new authorized handoff', latest, (h) => h && h.id !== previous);
};
const nativeJournal = () =>
  readFileSync(path.join(run.workspace, 'fixture-writer-receipts.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .filter((r) => r.session_id === writer.id);
const waitState = (id, state) =>
  until('handoff ' + state, latest, (h) => h?.id === id && h.state === state);
const source = () => git(repo, 'rev-parse', branch);
const readOnlyZeroWrites = () =>
  source() === base &&
  git(work, 'status', '--porcelain') === '' &&
  !existsSync(path.join(work, 'unauthorized.txt'));
const safe = (h) => ({
  id: h.id,
  session_id: h.session_id,
  turn_id: h.turn_id,
  state: h.state,
  reply: h.reply ?? null,
  version: h.contract_version,
  expected_head: h.expected_head,
  expected_target: h.expected_target,
  review_id: h.review_id ?? null,
  delivered_at: h.delivered_at ?? null,
  reply_at: h.reply_at ?? null,
  recalled_at: h.recalled_at ?? null,
});
const verdict = (value, summary) => ({
  tool: { name: 'review_verdict', arguments: { verdict: value, summary } },
});
const write = async (answer, reviewSteps) => {
  const current = await idle(),
    prev = source();
  const row = current.sessions.find((s) => s.id === writer.id);
  const msg = 'Write the approved answer ' + answer + '\n' + script(reviewSteps);
  const turn = await call(
    'session.send',
    {
      session_id: writer.id,
      input: script([{ write: { path: 'answer.txt', text: answer + '\n' } }, { commit: msg }]),
    },
    row.revision,
  );
  const after = await until(
    'separately authorized writer commit',
    board,
    (b) =>
      writerTurn(b).some((t) => t.id === turn.id && t.state === 'completed') && source() !== prev,
  );
  const head = source();
  check(
    'Separate writer turn committed ' + answer + ' on the registered branch',
    git(work, 'show', head + ':answer.txt') === answer &&
      git(work, 'status', '--porcelain') === '' &&
      writerTurn(after).find((t) => t.id === turn.id)?.delivery === 'delivered',
  );
  return { turn_id: turn.id, head };
};
const queueReview = async (head, stage) => {
  await refresh(head);
  await page.click(button('加入审查队列'));
  return until(
    'registered review reaches ' + stage,
    read,
    (v) =>
      v.stage === stage && v.reviews[0]?.head_sha === head && v.reviews[0].state === 'completed',
    36000,
  );
};
try {
  await page.click(button('项目'));
  await page.click(button('交付'));
  await page.click(button('签收此版本'));
  const valid = await until(
    'signed version',
    read,
    (v) => v.delivery.contract?.accepted && v.can_offer_handoff,
  );
  const list = await candidates();
  check(
    'Eligible receiver matches the original branch, worktree and writer',
    list.some(
      (c) =>
        c.session_id === writer.id && c.workspace_path === work && c.runtime === 'fixture-writer',
    ),
  );
  const bad = await offer();
  const failed = await waitState(bad.id, 'failed');
  await idle();
  check(
    'A write attempted in the confirmation turn fails without changing Git or creating an approval',
    readOnlyZeroWrites() && !(await board()).approvals?.some((a) => a.session_id === writer.id),
  );
  const no = await offer();
  const declined = await waitState(no.id, 'declined');
  await idle();
  check(
    'Only the addressed writer turn explicitly declines',
    declined.reply === 'declined' &&
      declined.delivered_at <= declined.reply_at &&
      readOnlyZeroWrites(),
  );
  const revoked = await offer();
  await waitState(revoked.id, 'delivered');
  await page.click(button('撤回交接'));
  const recalled = await waitState(revoked.id, 'recalled');
  await idle();
  const late = await latest();
  check(
    'The late native reply stays attached to the recalled handoff and causes no work',
    recalled.recalled_at &&
      recalled.delivered_at &&
      readOnlyZeroWrites() &&
      late.state === 'recalled' &&
      late.reply === 'accepted' &&
      late.reply_at >= recalled.recalled_at,
  );
  const yes = await offer(),
    accepted = await waitState(yes.id, 'accepted');
  await idle();
  check(
    'Explicit acceptance does not write a commit or start review',
    accepted.reply === 'accepted' &&
      accepted.turn_id !== declined.turn_id &&
      accepted.delivered_at <= accepted.reply_at &&
      readOnlyZeroWrites() &&
      (await read()).stage === 'writing',
  );
  await page.waitFor(
    `Array.from(document.querySelectorAll('article header button')).some(n => n.getAttribute('aria-label')?.startsWith('打开下一位写手会话') && n.getAttribute('aria-label').includes(${JSON.stringify(writer.id)}))`,
    'the exact accepted writer in the delivery header',
  );
  check(
    'Delivery header links to the exact accepted writer session',
    (await read()).next_session_id === writer.id,
  );
  proof.receipt_shot = await page.screenshot('handoff-receipt');
  const badCommit = await write('41', [verdict('fail', 'Expected answer 42.')]);
  const rejected = await queueReview(badCommit.head, 'fix');
  await refresh(badCommit.head);
  const fix = await offer(),
    repair = await waitState(fix.id, 'accepted');
  await idle();
  check(
    'Repair confirmation is bound to the rejected review and the exact writer head',
    repair.review_id === rejected.reviews[0].id &&
      repair.expected_head === badCommit.head &&
      source() === badCommit.head &&
      repair.session_id === writer.id,
  );
  const fixed = await write('42', [verdict('pass', 'The committed answer equals 42.')]);
  const passed = await queueReview(fixed.head, 'land');
  await page.click(button('运行门禁并落地'));
  await page.click(button('确认落地'));
  const landed = await until('project landing', read, (v) => v.stage === 'landed', 35000);
  check(
    'The real gate ran and the target contains the reviewed writer change',
    landed.landings[0].review_id === passed.reviews[0].id &&
      landed.landings[0].to_sha === git(repo, 'rev-parse', 'main') &&
      git(repo, 'show', 'main:answer.txt') === '42' &&
      landed.landings[0].gate_results?.some((g) => g.exit_code === 0),
  );
  const sent = nativeJournal().filter((x) => x.confirmation_only);
  const hist = landed.handoffs;
  check(
    'Every authorization maps to one distinct read-only native turn and nonce',
    sent.length === 5 &&
      new Set(sent.map((x) => x.turn_id)).size === 5 &&
      new Set(sent.map((x) => x.nonce_sha256)).size === 5 &&
      sent.every((x) => x.read_only && hist.some((h) => h.turn_id === x.turn_id)),
  );
  const brief = await query('project.delivery_brief', { project_id });
  const status = brief.deliveries.find((v) => v.id === d.id || v.delivery_id === d.id);
  check(
    'The project briefing contains the handoff reference without the prompt or nonce',
    !!status &&
      JSON.stringify(status).includes(repair.id) &&
      !JSON.stringify(brief).includes('The delivered answer is 42.') &&
      !JSON.stringify(brief).includes('ACCEPT '),
  );
  proof.evidence = {
    project_id,
    delivery_id: d.id,
    writer_session_id: writer.id,
    base,
    contract_version: valid.delivery.contract.version,
    handoffs: hist.map(safe),
    writes: [badCommit, fixed],
    reviews: landed.reviews.map((r) => ({
      id: r.id,
      head_sha: r.head_sha,
      verdicts: r.verdicts.map((v) => v.verdict),
    })),
    native_read_only_turns: sent.map(({ mode, turn_id, nonce_sha256 }) => ({
      mode,
      turn_id,
      nonce_sha256,
    })),
    landed_sha: landed.landings[0].to_sha,
    gate_steps: landed.landings[0].gate_results?.map((g) => ({
      name: g.name,
      exit_code: g.exit_code,
    })),
  };
  proof.shot = await page.screenshot(proof.id);
} catch (e) {
  proof.errors.push(e.message);
} finally {
  proof.errors.push(...(await errors()));
  page.close();
  console.log(JSON.stringify(proof, null, 2));
  if (proof.errors.length) process.exitCode = 1;
}
