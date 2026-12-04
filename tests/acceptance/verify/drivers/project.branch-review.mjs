import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../page.mjs';

const dir = process.argv[2];
let { run, page, query, poll, errors, newProject } = await open(dir, { ms: 75_000 });
const result = { id: 'project.branch-review', checks: [] };
const check = (what, ok) => result.checks.push({ what, ok: Boolean(ok) });
const { project_id, name, repo } = await newProject('branch-review-' + Date.now(), {
  'README.md': '# Review example\n',
  'answer.txt': 'before\n',
  'old.txt': 'retired\n',
});
const git = (...args) =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
const from_sha = git('rev-parse', 'HEAD');
git('switch', '-q', '-c', 'native-fix');
writeFileSync(path.join(repo, 'answer.txt'), 'after\n');
git('rm', '-q', 'old.txt');
git('commit', '-qam', 'Update answer and retire the old file');
const to_sha = git('rev-parse', 'HEAD');
writeFileSync(path.join(repo, 'local-only.txt'), 'uncommitted\n');
const button = (name) => ({ role: 'button', name, exact: true });
const field = (name) => ({ role: 'textbox', name, exact: true });
const text = () =>
  page.evaluate(`document.querySelector('section[aria-label="审查分支"]')?.innerText ?? ''`);
await page.click(button('项目'));
await page.click(button('审查分支'));
await page.fill(field('基准引用'), 'HEAD');
await page.click(button('预览审查范围'));
check(
  'Empty range explains why no reviewer can start',
  await poll(async () => (await text()).includes('没有已提交的文件改动')),
);
await page.fill(field('基准引用'), 'main');
await page.click(button('预览审查范围'));
const focus = 'Check the committed answer';
const steps = [
  {
    tool: {
      name: 'review_finding',
      arguments: {
        blocking: true,
        location: 'answer.txt:1',
        quote: 'after',
        evidence: 'The answer changed',
        impact: 'Investigate the changed answer',
        reproduction: 'Read answer.txt',
      },
    },
  },
  {
    tool: {
      name: 'review_verdict',
      arguments: { verdict: 'fail', summary: 'Investigate the changed answer' },
    },
  },
];
await page.fill(
  field('目标或验收条件（可选）'),
  focus + '\nfixture-script\n' + JSON.stringify(steps),
);
const paths = await page.evaluate(
  `[...document.querySelectorAll('section[aria-label="审查分支"] details li')].map(el=>el.textContent)`,
);
check(
  'Preview includes tracked deletion and excludes the uncommitted file',
  paths.includes('old.txt') && paths.includes('answer.txt') && !paths.includes('local-only.txt'),
);
await page.click(button('开始审查'));
const finished = await poll(async () => {
  const list = await query('project.range_reviews', { project_id });
  if (list.length !== 1) return null;
  const r = await query('review.read', { review_id: list[0].id });
  return r.state !== 'running' && r;
}, 15000);
check(
  'User entry starts one review for the exact commits without a conductor',
  finished?.range?.from_sha === from_sha &&
    finished?.range?.to_sha === to_sha &&
    !finished.session_id,
);
check(
  'The fixture reviewer records an explicit fail and a quoted finding',
  finished?.verdicts?.some((v) => v.verdict === 'fail') &&
    finished?.findings?.some((f) => f.quote === 'after' && f.location === 'answer.txt:1'),
);
if (finished?.findings?.some((f) => f.status === 'open')) {
  await page.click(button('不成立：Investigate the changed answer'));
}
check(
  'Resolving a finding persists the user decision while the original verdict stays recorded',
  await poll(async () => {
    if (!finished) return false;
    const r = await query('review.read', { review_id: finished.id });
    return r.findings[0]?.resolution?.outcome === 'wrong' && r.verdicts?.[0]?.verdict === 'fail';
  }),
);
result.errors = await errors();
try {
  await page.evaluate('location.reload()');
} catch {}
page.close();
({ page, query, poll, errors } = await open(dir));
await page.click(button('切换项目'));
await page.click({ role: 'menuitemradio', name, exact: false });
await page.click(button('项目'));
await page.click(button('审查分支'));
check(
  'Opening the project after renderer restart recovers the reviewed SHA, verdict and decision',
  await poll(async () => {
    const shown = await text();
    return (
      shown.includes(to_sha.slice(0, 7)) &&
      shown.includes('不通过') &&
      shown.includes('不成立') &&
      shown.includes('answer.txt:1')
    );
  }),
);
check(
  'The source branch, head and uncommitted file survive review unchanged',
  git('branch', '--show-current') === 'native-fix' &&
    git('rev-parse', 'HEAD') === to_sha &&
    git('status', '--porcelain') === '?? local-only.txt',
);
result.shot = await page.screenshot(result.id);
writeFileSync(path.join(repo, 'answer.txt'), 'fixed answer\n');
git('commit', '-qam', 'Address the review');
const fixSha = git('rev-parse', 'HEAD');
const cli = fileURLToPath(new URL('../../../../apps/cli/dist/index.js', import.meta.url));
const passSteps = [
  {
    tool: {
      name: 'review_verdict',
      arguments: { verdict: 'pass', summary: 'The updated answer is correct' },
    },
  },
];
const output = execFileSync(
  process.execPath,
  [
    cli,
    'review',
    '--base',
    'main',
    '--runtime',
    'fixture',
    '--focus',
    'Check the fix\nfixture-script\n' + JSON.stringify(passSteps),
    '--data-dir',
    path.join(run.workspace, 'state'),
  ],
  {
    cwd: repo,
    timeout: 25000,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  },
);
check(
  'The native CLI returns a passing fixture verdict for the fixed head',
  output.includes('fixture: pass') && git('rev-parse', 'HEAD') === fixSha,
);
check(
  'The open desktop history receives the CLI result and its new SHA',
  await poll(async () => {
    const shown = await text();
    return shown.includes(fixSha.slice(0, 7)) && shown.includes('The updated answer is correct');
  }),
);
await page.click({ role: 'combobox', name: '最近的分支审查', exact: true });
await page.click({ role: 'option', name: to_sha.slice(0, 7), exact: false });
check(
  'An engineer can return to the earlier rejection and see that checkout has advanced',
  await poll(async () => {
    const shown = await text();
    return (
      shown.includes('与已审提交') && shown.includes(fixSha.slice(0, 7)) && shown.includes('不成立')
    );
  }),
);
result.errors.push(...(await errors()));
console.log(JSON.stringify(result, null, 2));
page.close();
