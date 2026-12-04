import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../page.mjs';

const dir = process.argv[2];
let { run, page, query, call, poll, errors, newProject } = await open(dir, { ms: 95_000 });
const result = { id: 'project.delivery', checks: [] };
const check = (what, ok, got) => result.checks.push({ what, ok: Boolean(ok), got });
const { project_id, name, repo } = await newProject('delivery-chain-' + Date.now(), {
  'README.md': '# Temporary delivery repository\n',
  'verify.mjs':
    "import { strictEqual } from 'node:assert';\nimport { readFileSync } from 'node:fs';\nstrictEqual(readFileSync('answer.txt', 'utf8').trim(), '42');\nstrictEqual(readFileSync('release.txt', 'utf8').trim(), 'ready');\n",
  'answer.txt': '0\n',
  'release.txt': 'draft\n',
});
const node = process.env.PANTHEON_TEST_NODE || process.execPath;
const cli =
  process.env.PANTHEON_TEST_CLI ||
  fileURLToPath(new URL('../../../../apps/cli/dist/index.js', import.meta.url));
const target = 'main';
const branch = 'writer-fix';
const worktree = path.join(run.workspace, 'delivery-writer');
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
const initial = git(repo, 'rev-parse', 'HEAD');
git(repo, 'worktree', 'add', '-q', '-b', branch, worktree, target);
const projectRevision = (await query('board', { project_id })).projects.find(
  (p) => p.id === project_id,
).revision;
await call(
  'project.gate.set',
  {
    project_id,
    root: repo,
    commands: [{ name: 'delivery acceptance', argv: [node, 'verify.mjs'] }],
  },
  projectRevision,
);
const button = (name) => ({ role: 'button', name, exact: true });
const option = async (label, value) => {
  await page.click({ role: 'combobox', name: label, exact: true });
  const highlighted = `document.getElementById(document.querySelector('[role=combobox][aria-label=' + JSON.stringify(${JSON.stringify(label)}) + ']')?.getAttribute('aria-controls'))?.querySelector('[role=option][data-highlighted]')`;
  await page.waitFor(`!!${highlighted}`, `${label} list open`);
  const current = () => page.evaluate(`${highlighted}?.textContent.trim()`);
  for (let index = 0; index < 8; index++) {
    if ((await current()) === value) {
      await page.press('Enter');
      await page.waitFor(
        `document.querySelector('[role=combobox][aria-label=' + JSON.stringify(${JSON.stringify(label)}) + ']')?.textContent.trim() === ${JSON.stringify(value)}`,
        `selection ${label} → ${value}`,
      );
      return;
    }
    await page.press('ArrowDown');
  }
  throw new Error(`Could not select ${value} for ${label}`);
};
const title = 'Verify answer and release marker';
await page.click(button('项目'));
await page.click(button('交付'));
await page.click(button('新建交付'));
await page.fill({ role: 'textbox', name: '交付名称', exact: true }, title);
await option('工作分支', branch);
await option('写手运行时', 'fixture-writer');
await option('审查运行时', 'fixture');
await page.click(button('创建交付'));
const deliveries = () => query('project.deliveries', { project_id });
const created = await poll(async () =>
  (await deliveries()).find((d) => d.delivery.title === title),
);
if (!created) throw new Error('The delivery was not created');
const id = created.delivery.id;
const read = () => query('delivery.read', { delivery_id: id });
const until = (pred) =>
  poll(async () => {
    const row = await read();
    return pred(row) && row;
  }, 15000);
check(
  'Desktop records one work item waiting on the assigned writer',
  created.stage === 'writing' && created.next_actor === 'fixture-writer',
);
const newCommit = (message, steps, changes) => {
  for (const [file, value] of Object.entries(changes))
    writeFileSync(path.join(worktree, file), value + '\n');
  git(worktree, 'commit', '-qam', message + '\nfixture-script\n' + JSON.stringify(steps));
  return git(worktree, 'rev-parse', 'HEAD');
};
const tool = (name, args) => ({ tool: { name, arguments: args } });
const failure = [
  tool('review_finding', {
    location: 'answer.txt:1',
    quote: '41',
    evidence: 'Expected answer 42',
    impact: 'Answer is one short',
    blocking: true,
    reproduction: 'Read answer.txt',
  }),
  tool('review_verdict', { verdict: 'fail', summary: 'Use the accepted answer' }),
];
const pass = [
  tool('review_verdict', { verdict: 'pass', summary: 'Reviewed the committed candidate' }),
];
const first = newCommit('Writer updates the answer', failure, { 'answer.txt': '41' });
const pending = await until((d) => d.stage === 'review' && d.head_sha === first);
check(
  'External writer commit is linked by exact head and routed to the reviewer',
  pending?.next_actor === 'fixture' && pending.base_sha === initial,
);
await page.click(button('刷新交付'));
await page.click(button('开始外审'));
const rejected = await until((d) => d.stage === 'fix');
check(
  'Real fixture reviewer reports a blocking finding and hands work back to writer',
  rejected?.reviews[0]?.head_sha === first &&
    rejected.reviews[0].verdicts[0]?.verdict === 'fail' &&
    rejected.reviews[0].blocking_findings === 1 &&
    rejected.next_actor === 'fixture-writer',
);
const oldReview = rejected?.reviews[0]?.id;
const rendererErrors = await errors();
try {
  await page.evaluate('location.reload()');
} catch {}
page.close();
({ run, page, query, call, poll, errors } = await open(dir, { ms: 110_000 }));
await page.click(button('切换项目'));
await page.click({ role: 'menuitemradio', name, exact: false });
await page.click(button('项目'));
const selected = await page.evaluate("document.body.innerText.includes('交付时间线')");
if (!selected) await page.click(button('交付'));
const pageHas = (...chunks) =>
  poll(async () => {
    const text = await page.evaluate('document.body.innerText');
    return chunks.every((chunk) => text.includes(chunk));
  });
check(
  'Renderer restart restores the work, reviewed SHA, and next writer',
  await pageHas(title, first.slice(0, 7), 'fixture-writer', '交付时间线'),
);
const second = newCommit('Writer fixes the reviewed defect', pass, { 'answer.txt': '42' });
const required = await until((d) => d.head_sha === second && d.stage === 'review');
check(
  'The new commit invalidates the older verdict and keeps its receipt',
  required && !required.can_land && required.reviews.some((r) => r.id === oldReview),
);
const dataDir = path.join(run.workspace, 'state');
const command = (...args) =>
  spawnSync(node, [cli, ...args, '--data-dir', dataDir], {
    cwd: worktree,
    timeout: 25000,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
const passCli = command('review', '--delivery', id);
const ready = await until((d) => d.stage === 'land');
check(
  'Native CLI revises the same delivery with a passing verdict for the fixed SHA',
  passCli.status === 0 &&
    passCli.stdout.includes('fixture: pass') &&
    ready?.reviews[0]?.head_sha === second &&
    ready.can_land,
  passCli.stderr?.slice(0, 450),
);
await page.click(button('运行门禁并落地'));
await page.click(button('确认落地'));
const blocked = await until((d) => d.stage === 'blocked' && d.landings[0]?.state === 'blocked');
check(
  'The gate failure is attached to the same work and leaves main at its original commit',
  blocked?.landings[0]?.reason === 'gate_failed' &&
    blocked.landings[0].head_sha === second &&
    blocked.landings[0].review_id === ready.reviews[0].id &&
    git(repo, 'rev-parse', 'HEAD') === initial,
);
const third = newCommit('Writer addresses the project gate', pass, { 'release.txt': 'ready' });
const stale = command('land', '--delivery', id);
check(
  'No old review can admit a newer source commit',
  stale.status === 1 && git(repo, 'rev-parse', 'HEAD') === initial,
  stale.stderr?.slice(0, 350),
);
const thirdReview = command('review', '--delivery', id);
check(
  'Review of the third commit passes',
  thirdReview.status === 0,
  thirdReview.stderr?.slice(0, 350),
);
const landCli = command('land', '--delivery', id, '--message', 'Accept verified delivery');
const landed = await until((d) => d.stage === 'landed');
const receipt = landed?.landings.find((r) => r.state === 'landed');
const tip = git(repo, 'rev-parse', 'HEAD');
check(
  'A gate pass advances main and records both the reviewed and final SHA',
  landCli.status === 0 &&
    receipt?.head_sha === third &&
    receipt.to_sha === tip &&
    tip !== third &&
    receipt.gate_results[0]?.exit_code === 0,
  landCli.stderr?.slice(0, 500),
);
check(
  'The landed commit contains both fixes and retains the exact review reference',
  git(repo, 'show', 'HEAD:answer.txt') === '42' &&
    git(repo, 'show', 'HEAD:release.txt') === 'ready' &&
    landed?.reviews.find((r) => r.id === receipt?.review_id)?.head_sha === third,
);
git(repo, 'worktree', 'remove', worktree);
git(repo, 'branch', '-D', branch);
const history = await read();
check(
  'Removing the source branch leaves the landing and all prior evidence readable',
  history.stage === 'landed' &&
    history.landings.length === 2 &&
    history.reviews.length === 3 &&
    history.landings[0]?.to_sha === tip,
);
check(
  'The project view shows completion, the landed target SHA, and the previous target',
  (await pageHas(
    title,
    tip.slice(0, 7),
    '交付时间线',
    '落地前的目标提交 ' + initial.slice(0, 7),
  )) &&
    (await page.evaluate(
      `document.querySelector('article[aria-label=' + JSON.stringify(${JSON.stringify(title)}) + '] code[title=' + JSON.stringify(${JSON.stringify(tip)}) + ']')?.closest('.dv-ref')?.textContent.includes('main')`,
    )),
);
result.evidence = {
  delivery_id: id,
  writer: 'external Git fixture',
  reviewer: 'fixture',
  reviewed_heads: [first, second, third],
  target_before: initial,
  target_after: tip,
  reviews: history.reviews.map((r) => ({
    id: r.id,
    head_sha: r.head_sha,
    state: r.state,
    verdicts: r.verdicts.map((v) => v.verdict),
  })),
  landings: history.landings.map((r) => ({
    id: r.id,
    review_id: r.review_id,
    head_sha: r.head_sha,
    to_sha: r.to_sha,
    state: r.state,
    reason: r.reason,
    gates: r.gate_results.map((g) => ({ name: g.name, exit_code: g.exit_code })),
  })),
};
result.shot = await page.screenshot(result.id);
result.errors = [...rendererErrors, ...(await errors())];
console.log(JSON.stringify(result, null, 2));
page.close();
