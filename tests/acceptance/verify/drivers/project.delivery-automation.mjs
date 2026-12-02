import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { open } from '../page.mjs';

const dir = process.argv[2];
let { run, page, query, call, errors, poll, newProject } = await open(dir, { ms: 90000 });
const result = { id: 'project.delivery-automation', checks: [], errors: [] };
const check = (what, ok, got) => result.checks.push({ what, ok: Boolean(ok), got });
const { project_id, repo, name } = await newProject('contract-automation-' + Date.now(), {
  'README.md': '# Test delivery automation\n',
  'answer.txt': '0\n',
  'verify.mjs':
    "import {readFileSync} from 'node:fs';import assert from 'node:assert/strict';assert.equal(readFileSync('answer.txt','utf8').trim(),'42');\n",
});
const node = process.env.PANTHEON_TEST_NODE || process.execPath;
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
const base = git(repo, 'rev-parse', 'main');
const work = path.join(run.workspace, 'automation-writer');
git(repo, 'worktree', 'add', '-q', '-b', 'answer', work, 'main');
const commit = (content, steps) => {
  writeFileSync(path.join(work, 'answer.txt'), content + '\n');
  git(
    work,
    'commit',
    '-qam',
    'Set answer ' + content + '\nfixture-script\n' + JSON.stringify(steps),
  );
  return git(work, 'rev-parse', 'HEAD');
};
const verdict = (value, summary) => ({
  tool: { name: 'review_verdict', arguments: { verdict: value, summary } },
});
const rejectedSha = commit('41', [{ wait: 1400 }, verdict('fail', 'The answer needs to be 42')]);
const project = (await query('board', { project_id })).projects.find((p) => p.id === project_id);
await call(
  'project.gate.set',
  { project_id, root: repo, commands: [{ name: 'verify answer', argv: [node, 'verify.mjs'] }] },
  project.revision,
);
const title = 'Release the exact answer';
const delivery = await call('delivery.create', {
  project_id,
  root: repo,
  branch: 'answer',
  target_branch: 'main',
  title,
  writer: 'fixture-writer',
  reviewer: 'fixture',
  criteria: ['The answer is 42.'],
});
const params = { delivery_id: delivery.id };
const read = () => query('delivery.read', params);
const jobs = () => query('project.delivery_dispatches', { project_id });
const trials = () => query('project.review_experiments', { project_id });
const button = (name) => ({ role: 'button', name, exact: true });
const field = (name) => ({ role: 'textbox', name, exact: true });
const until = (read, predicate) =>
  poll(async () => {
    const x = await read();
    return predicate(x) && x;
  }, 36000);
const text = (s) => poll(async () => (await page.evaluate('document.body.innerText')).includes(s));
const openProject = async () => {
  await page.click(button('项目'));
  if (!(await page.evaluate("!!document.querySelector('section[aria-label=交付]')")))
    await page.click(button('交付'));
};
await openProject();
check(
  'Draft blocks linked review and landing before the user signs',
  (await read()).reason === 'delivery_contract_unaccepted' && (await text('草稿，待签收')),
);
await page.click(button('签收此版本'));
const signed = await until(read, (d) => d.delivery.contract?.accepted);
check(
  'Desktop records the actor and exact first contract version',
  signed?.delivery.contract?.version === 1 && !!signed.delivery.contract.accepted.by,
);
await page.click(button('加入审查队列'));
const authorized = await until(jobs, (a) => a.length === 1);
check(
  'Explicit queue captures the reviewed SHA and signed contract version',
  authorized?.[0]?.head_sha === rejectedSha &&
    authorized[0].base_sha === base &&
    authorized[0].contract_version === 1,
);
result.errors.push(...(await errors()));
try {
  await page.evaluate('location.reload()');
} catch {}
page.close();
const completed = await until(jobs, (a) => a[0]?.state === 'completed');
check(
  'Daemon completes the authorized review independently of the window',
  !!completed?.[0]?.acknowledged_at &&
    completed[0].review_id &&
    completed[0].head_sha === rejectedSha,
);
if (!completed) {
  result.evidence = { dispatches: await jobs(), delivery: await read() };
  console.log(JSON.stringify(result, null, 2));
  process.exit(1);
}
({ run, page, query, call, errors, poll } = await open(dir, { ms: 95000 }));
await page.click(button('切换项目'));
await page.click({ role: 'menuitemradio', name, exact: false });
await openProject();
check(
  'Project reopens on the same rejected review and its runtime receipt',
  (await text('需要返工')) && (await text('确认接收')),
);
const briefing = await query('project.delivery_brief', { project_id });
check(
  'Bot reads the next writer and exact previous dispatch without contract text',
  briefing.deliveries[0]?.next_actor === 'fixture-writer' &&
    briefing.deliveries[0]?.dispatch?.review_id === completed[0].review_id &&
    !JSON.stringify(briefing).includes('The answer is 42.'),
);
await page.click({ role: 'button', name: '添加到项目', exact: true });
await page.click({ role: 'menuitem', name: '复审实验', exact: true });
await page.fill(field('实验名称'), 'Prior criterion context trial');
await page.click(button('开始实验'));
const running = await until(
  trials,
  (rows) => rows[0]?.experiment.label === 'Prior criterion context trial',
);
check(
  'Opt-in opens one actual project workflow experiment',
  running?.length === 1 && running[0].experiment.stopped_at === undefined,
);
const fixedSha = commit('42', [verdict('pass', 'The answer is exactly 42')]);
await page.click(button('刷新交付'));
await page.waitFor(
  `Array.from(document.querySelectorAll('article code[title]')).some(code => code.title === ${JSON.stringify(fixedSha)})`,
  'the refreshed queue shows the new commit',
);
await page.click(button('加入审查队列'));
const fixed = await until(read, (x) => x.stage === 'land' && x.head_sha === fixedSha);
check(
  'A new authorized candidate has its own passing review',
  fixed?.reviews[0]?.state === 'completed' &&
    fixed.reviews[0].head_sha === fixedSha &&
    fixed.reviews[0].contract_version === 1,
);
const report = (await trials())[0];
check(
  'The experiment records an attributed observation and receipt rather than an estimate',
  report?.recent.length === 1 &&
    report.recent[0].head_sha === fixedSha &&
    report.recent[0].exposure.previous_review_id === completed[0].review_id,
);
await page.click(button('编辑契约'));
await page.fill(field('验收条件（每行一条）'), 'The answer is 42.\nA gate must prove the output.');
await page.click(button('保存新版本'));
const newDraft = await until(read, (x) => x.delivery.contract?.version === 2);
check(
  'A changed contract invalidates the previous permission even at the same SHA',
  newDraft?.head_sha === fixedSha && !newDraft.can_land && !newDraft.delivery.contract.accepted,
);
await page.click(button('签收此版本'));
const revised = await until(
  read,
  (x) => x.delivery.contract?.version === 2 && x.delivery.contract.accepted,
);
check(
  'Signing the new version still requires a review of that version',
  revised?.can_review && !revised.can_land && revised.reviews.some((r) => r.contract_version === 1),
);
await page.click(button('加入审查队列'));
const newReview = await until(
  read,
  (x) => x.stage === 'land' && x.reviews[0]?.contract_version === 2,
);
await page.click(button('运行门禁并落地'));
await page.click(button('确认落地'));
const landed = await until(read, (x) => x.stage === 'landed');
check(
  'Landing binds the exact signed contract and its new review to the Git target',
  landed?.landings[0]?.contract_version === 2 &&
    landed.landings[0].review_id === newReview?.reviews[0].id &&
    landed.landings[0].to_sha === git(repo, 'rev-parse', 'main'),
);
await page.click(button('停止实验'));
const stopped = await until(trials, (x) => x[0]?.experiment.stopped_at !== undefined);
check(
  'Experiment rollback preserves past observations',
  stopped?.[0]?.recent[0]?.head_sha === fixedSha,
);
result.evidence = {
  delivery_id: delivery.id,
  first_sha: rejectedSha,
  final_sha: landed?.landings[0]?.to_sha,
  project_id,
  experiment: stopped?.[0],
  dispatches: await jobs(),
};
result.shot = await page.screenshot(result.id);
result.errors.push(...(await errors()));
console.log(JSON.stringify(result, null, 2));
page.close();
