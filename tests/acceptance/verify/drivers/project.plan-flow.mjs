import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { open } from '../page.mjs';
const runDir = process.argv[2];
let { page, query, call, errors, poll, names, newProject } = await open(runDir, {
  ms: 300_000,
});
const result = { id: 'project.plan-flow', checks: [] };
const check = (what, ok, got) => result.checks.push({ what, ok: Boolean(ok), got });

const stamp = Date.now();
const files = (name) => ({
  'README.md': `# ${name}\n`,
  'src/index.ts': 'export const answer = 42;\n',
  'package.json': `{ "name": "${name}", "private": true }\n`,
});
// A project whose main agent writes plan; resolves once project.plan has it.
const planned = async (name, plan) => {
  const { project_id } = await newProject(name, files(name));
  const main = await call('session.create', {
    project_id,
    runtime: 'fixture',
    purpose: 'conductor',
    input: `${name}-main\nfixture-script\n${JSON.stringify([
      { tool: { name: 'write_plan', arguments: plan } },
      { say: 'planned' },
    ])}`,
  });
  const read = await poll(async () => {
    const [p, all] = await Promise.all([
      query('project.plan', { project_id }),
      query('session.list', { project_id }),
    ]);
    const m = all.find((s) => s.id === main.id);
    return p.plan?.items.length === plan.items.length && m?.last_turn?.state === 'completed' && p;
  }, 30_000);
  return { project_id, plan: read?.plan };
};
const viewSwitch = () =>
  page.evaluate(`(() => {
    const g = [...document.querySelectorAll('[role=radiogroup]')].find((e) => e.getAttribute('aria-label') === '计划的视图' && e.getClientRects().length);
    if (!g) return null;
    return {
      inTopBar: !!g.closest('.tb-end'),
      radios: [...g.querySelectorAll('[role=radio]')].map((r) => ({ name: r.textContent.trim(), checked: r.getAttribute('aria-checked') === 'true' })),
    };
  })()`);
const listShown = () =>
  page.evaluate(
    `[...document.querySelectorAll('section[aria-label="计划"] li.pj-it')].filter((e) => e.getClientRects().length).length`,
  );

// A plan whose items wait for nothing still opens on the flow.
const FLAT = `verify-plan-flat-${stamp}`;
const flat = await planned(FLAT, {
  milestones: [{ id: 'm', title: `里程碑-${stamp}` }],
  items: [
    { id: 'a', title: `flat-a-${stamp}`, milestone: 'm' },
    { id: 'b', title: `flat-b-${stamp}`, milestone: 'm' },
  ],
});
check(
  '前置：没有依赖的计划写入',
  flat.plan,
  flat.plan?.items.map((i) => i.depends_on ?? null),
);
await page.click({ role: 'button', name: '项目', exact: true });
const flatSwitch = await poll(async () => (await viewSwitch()) ?? false);
check(
  '没有依赖的计划也有 "列表 / 流程 / 历史"，默认流程',
  JSON.stringify(flatSwitch?.radios) ===
    JSON.stringify([
      { name: '列表', checked: false },
      { name: '流程', checked: true },
      { name: '历史', checked: false },
    ]),
  flatSwitch,
);
await page.click({ role: 'radio', name: '列表', exact: true });
check('切到 "列表" 后显示两行', await poll(async () => (await listShown()) === 2));

// A plan where one item waits for another.
const FLOW = `verify-plan-flow-${stamp}`;
const T = { up: `flow-up-${stamp}`, down: `flow-down-${stamp}`, free: `flow-free-${stamp}` };
const flow = await planned(FLOW, {
  milestones: [{ id: 'm', title: `里程碑-${stamp}` }],
  items: [
    { id: 'up', title: T.up, milestone: 'm' },
    { id: 'down', title: T.down, milestone: 'm', depends_on: ['up'] },
    { id: 'free', title: T.free, milestone: 'm' },
  ],
});
check(
  '前置：project.plan 有一项依赖另一项',
  flow.plan?.items.find((i) => i.id === 'down')?.depends_on?.[0] === 'up',
  flow.plan?.items.map((i) => [i.id, i.depends_on ?? null]),
);
await page.click({ role: 'button', name: '项目', exact: true });
const sw = await poll(async () => (await viewSwitch()) ?? false);
check(
  '顶栏右端有 "列表 / 流程 / 历史" 切换，没存过选择时默认流程',
  sw?.inTopBar &&
    JSON.stringify(sw.radios) ===
      JSON.stringify([
        { name: '列表', checked: false },
        { name: '流程', checked: true },
        { name: '历史', checked: false },
      ]),
  sw,
);
await page.click({ role: 'radio', name: '流程', exact: true });
const nodeNames = async () => {
  const out = {};
  // A card is named by its item's title and state; the edges' names hold the title too.
  for (const title of Object.values(T))
    out[title] = (await names(title))
      .map((n) => n.name)
      .filter((n) => n.startsWith(`${title}，`) || n.startsWith(`${title}, `));
  return out;
};
const nodes = await poll(async () => {
  const n = await nodeNames();
  return Object.values(n).every((x) => x.length === 1) && (await listShown()) === 0 && n;
});
result.nodes = nodes || (await nodeNames());
check(
  '切到 "流程" 后列表收起，每项一个节点（按无障碍名找到，每个标题恰一个）',
  nodes,
  result.nodes,
);
const nodeCount = await page.evaluate(
  `[...document.querySelectorAll('section[aria-label="计划"] .react-flow__node-item')].filter((e) => e.getClientRects().length).length`,
);
const milestones = await page.evaluate(
  `[...document.querySelectorAll('section[aria-label="计划"] .react-flow__node-milestone')].map((e) => e.getAttribute('aria-label'))`,
);
check(
  '里程碑汇合节点：一个，名字是里程碑标题加状态',
  JSON.stringify(milestones) === JSON.stringify([`里程碑 里程碑-${stamp}，进行中`]),
  milestones,
);
check('后端对照：节点数等于 project.plan 的项数', nodeCount === flow.plan?.items.length, {
  ui: nodeCount,
  daemon: flow.plan?.items.length,
});
check('对照组：不存在的标题找不到节点', (await names(`flow-absent-${stamp}`)).length === 0);
result.shot = await page.screenshot(result.id);

// Clicking a node opens its item's inspector.
await page.click({ name: T.down, exact: true });
const inspector = (title) =>
  page.evaluate(
    `[...document.querySelectorAll('aside')].some((e) => e.getClientRects().length && e.getAttribute('aria-label') === ${JSON.stringify(`${title} 的详情`)})`,
  );
const opened = await poll(() => inspector(T.down));
check(`点节点 ${T.down} 打开它的计划项检查器`, opened);
check('对照组：另一项的检查器没开', !(await inspector(T.up)));

// After a reload the project still shows the flow.
const stored = await page.evaluate(`localStorage.getItem('pantheon.planView.${flow.project_id}')`);
const flatStored = await page.evaluate(
  `localStorage.getItem('pantheon.planView.${flat.project_id}')`,
);
check(
  '选择按项目记在 localStorage(没改过默认流程的项目可以不存)',
  (stored === 'flow' || stored === null) && flatStored === 'list',
  {
    stored,
    flatStored,
  },
);
try {
  await page.evaluate('location.reload()');
} catch {}
page.close();
({ page, query, call, errors, poll, names, newProject } = await open(runDir, { ms: 300_000 }));
await page.click({ role: 'button', name: '切换项目', exact: true });
await page.click({ role: 'menuitemradio', name: FLOW, exact: false });
await page.waitFor(
  `(document.querySelector('button[aria-label="切换项目"]')?.textContent ?? '').includes(${JSON.stringify(FLOW)})`,
  `the sidebar to show project ${FLOW}`,
);
await page.click({ role: 'button', name: '项目', exact: true });
const after = await poll(async () => {
  const s = await viewSwitch();
  const n = await nodeNames();
  return (
    s?.radios.find((r) => r.checked)?.name === '流程' &&
    Object.values(n).every((x) => x.length === 1) && { switch: s, nodes: n }
  );
});
check('刷新后仍是流程：切换选中 "流程"，节点还在', after, after || (await viewSwitch()));

// Milestones gate one another: the first is done, the second open, the third locked.
const GATE = `verify-plan-gate-${stamp}`;
const M = { one: `阶段一-${stamp}`, two: `阶段二-${stamp}`, three: `阶段三-${stamp}` };
const G = {
  b: `gate-b-${stamp}`,
  c: `gate-c-${stamp}`,
  writer: `gate-writer-${stamp}`,
  early: `gate-early-${stamp}`,
};
const { project_id: gateId, repo: gateRepo } = await newProject(GATE, files(GATE));
const gateRoot =
  (await query('project.read', { project_id: gateId })).project?.roots?.[0] ?? gateRepo;
await call(
  'project.gate.set',
  {
    project_id: gateId,
    root: gateRoot,
    commands: [{ name: 'pass-step', argv: ['sh', '-c', 'exit 0'] }],
  },
  (await query('board', { project_id: gateId })).projects.find((p) => p.id === gateId).revision,
);
const spawnFor = (item, title, steps) => ({
  tool: {
    name: 'spawn_session',
    arguments: {
      runtime: 'fixture',
      plan_item: item,
      input: `${title}\nfixture-script\n${JSON.stringify(steps)}`,
    },
  },
});
const gateMain = await call('session.create', {
  project_id: gateId,
  runtime: 'fixture',
  purpose: 'conductor',
  input: `${GATE}-main\nfixture-script\n${JSON.stringify([
    {
      tool: {
        name: 'write_plan',
        arguments: {
          milestones: [
            { id: 'one', title: M.one },
            { id: 'two', title: M.two },
            { id: 'three', title: M.three },
          ],
          items: [
            { id: 'a', title: `gate-a-${stamp}`, milestone: 'one', dropped: true },
            { id: 'b', title: G.b, milestone: 'two' },
            { id: 'c', title: G.c, milestone: 'three' },
          ],
        },
      },
    },
    spawnFor('b', G.writer, [
      { write: { path: 'src/gate.ts', text: `export const gate = ${stamp};\n` } },
      { commit: `gate ${stamp}` },
      { say: 'done' },
    ]),
    spawnFor('c', G.early, [{ say: 'too early' }]),
    { say: 'ok' },
  ])}`,
});
const gateView = () => query('project.plan', { project_id: gateId });
const statesOf = async () => (await gateView()).plan?.milestones.map((m) => m.state);
const writer = await poll(async () => {
  const all = await query('session.list', { project_id: gateId });
  const main = all.find((x) => x.id === gateMain.id);
  const w = all.find((x) => x.title === G.writer);
  return (
    main?.last_turn &&
    !['queued', 'running'].includes(main.last_turn.state) &&
    w?.last_turn?.state === 'completed' &&
    w
  );
}, 60_000);
const gatePlan = (await gateView()).plan;
const sessionsAll = await query('session.list', { project_id: gateId });
check(
  '起会话时带 plan_item:锁定里程碑的项被拒，没有起会话；开放里程碑的项起了会话并记进计划',
  writer &&
    !sessionsAll.some((x) => x.title === G.early) &&
    JSON.stringify(gatePlan?.items.find((i) => i.id === 'b')?.session_ids) ===
      JSON.stringify([writer.id]) &&
    !gatePlan?.items.find((i) => i.id === 'c')?.session_ids?.length,
  {
    writer: writer?.id,
    sessions: sessionsAll.map((x) => x.title),
    items: gatePlan?.items.map((i) => [i.id, i.session_ids]),
  },
);
check(
  '前置：daemon 判第一个完成、第二个进行中、第三个锁定',
  JSON.stringify(await statesOf()) === JSON.stringify(['done', 'open', 'locked']),
  await statesOf(),
);
await page.click({ role: 'button', name: '项目', exact: true });
const msNames = () =>
  page.evaluate(
    `[...document.querySelectorAll('section[aria-label="计划"] .react-flow__node-milestone')].filter((e) => e.getClientRects().length).map((e) => e.getAttribute('aria-label'))`,
  );
const lockedLanes = () =>
  page.evaluate(
    `[...document.querySelectorAll('section[aria-label="计划"] .pc-lanes [role=group]')].map((e) => e.getAttribute('aria-label') ?? '').filter((n) => n.includes('锁定'))`,
  );
const shown = await poll(async () => {
  const n = await msNames();
  return n.length === 2 && n;
}, 20_000);
check(
  '画布上第二个里程碑进行中，第三个锁定并写出等第二个完成（只有放弃项的第一个不画）',
  shown &&
    shown[0] === `里程碑 ${M.two}，进行中` &&
    shown[1] === `里程碑 ${M.three}，锁定，等 ${M.two} 完成`,
  shown || (await msNames()),
);
const locked = await lockedLanes();
check('锁定的泳道只有第三个里程碑的', locked.length === 1 && locked[0].includes(M.three), locked);
result.gateShot = await page.screenshot(`${result.id}-gate`);

const toggled = await page.evaluate(`(() => {
  const node = [...document.querySelectorAll('section[aria-label="计划"] .react-flow__node-milestone')].find((e) => (e.getAttribute('aria-label') ?? '').startsWith(${JSON.stringify(`里程碑 ${M.two}，`)}));
  const box = node && [...node.querySelectorAll('label')].find((l) => l.textContent.trim() === '需要我验收')?.querySelector('input[type=checkbox]');
  if (!box) return false;
  box.click();
  return true;
})()`);
check('第二个里程碑节点上有 "需要我验收" 开关', toggled);
const required = await poll(
  async () => (await gateView()).plan?.milestones[1]?.require_user_accept === true,
);
check('打开开关后 daemon 记下第二个里程碑需要用户验收', required);

await poll(async () => {
  const b = (await gateView()).plan?.items.find((i) => i.id === 'b');
  return b?.gate_runs.length > 0 && b.status === 'ready';
}, 60_000);
const writerRev = (await query('board', { project_id: gateId })).sessions.find(
  (x) => x.id === writer?.id,
)?.revision;
await call('session.merge', { session_id: writer?.id }, writerRev);
const waiting = await poll(
  async () =>
    JSON.stringify(await statesOf()) === JSON.stringify(['done', 'waiting_you', 'locked']),
  60_000,
);
check('第二个里程碑的项落地后它等你验收，第三个仍锁定', waiting, await statesOf());
const needs = (await query('needs_you.list', { project_id: gateId })).items.filter(
  (i) => i.kind === 'milestone_accept',
);
check(
  'needs_you.list 有一条第二个里程碑的验收',
  needs.length === 1 && needs[0].milestone?.title === M.two,
  needs.map((i) => i.milestone),
);
const waitingNode = await poll(async () => {
  const n = await msNames();
  return n[0] === `里程碑 ${M.two}，等你验收` && n;
}, 20_000);
const nodeButtons = await page.evaluate(`(() => {
  const node = [...document.querySelectorAll('section[aria-label="计划"] .react-flow__node-milestone')].find((e) => (e.getAttribute('aria-label') ?? '').startsWith(${JSON.stringify(`里程碑 ${M.two}，`)}));
  return node ? [...node.querySelectorAll('button')].map((b) => b.textContent.trim()) : null;
})()`);
check(
  '画布上第二个里程碑显示等你验收，节点上没有验收按钮',
  waitingNode && nodeButtons && !nodeButtons.includes('验收'),
  { names: waitingNode || (await msNames()), nodeButtons },
);
result.gateShot2 = await page.screenshot(`${result.id}-gate-waiting`);

const all = (await query('needs_you.list')).items.length;
await page.click({ role: 'button', name: `${all} 件事等你`, exact: true });
const accepted = await poll(() =>
  page.evaluate(`(() => {
    const row = [...document.querySelectorAll('li')].find((li) => li.getClientRects().length && li.textContent.includes(${JSON.stringify(M.two)}));
    const button = row && [...row.querySelectorAll('button')].find((b) => b.textContent.trim() === '验收');
    if (!button) return false;
    button.click();
    return true;
  })()`),
);
check('"需要你" 里第二个里程碑这一行有 "验收" 按钮', accepted);
const unlocked = await poll(
  async () => JSON.stringify(await statesOf()) === JSON.stringify(['done', 'done', 'open']),
  20_000,
);
check('验收后第二个完成，第三个解锁', unlocked, await statesOf());
await page.evaluate(
  `(document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
);
const opened3 = await poll(async () => {
  const n = await msNames();
  return n[1] === `里程碑 ${M.three}，进行中` && (await lockedLanes()).length === 0 && n;
}, 20_000);
check('画布上第三个里程碑变成进行中，没有锁定的泳道', opened3, await msNames());
result.gateShot3 = await page.screenshot(`${result.id}-gate-open`);

// A milestone with its own check: it fails first, shows the failed command and its log, then passes on a rerun.
const CHECK = `verify-plan-check-${stamp}`;
const K = { x: `验收一-${stamp}`, y: `验收二-${stamp}`, writer: `check-writer-${stamp}` };
const FLAG = path.join(path.dirname(runDir), `check-flag-${stamp}`);
const { project_id: checkId, repo: checkRepo } = await newProject(CHECK, files(CHECK));
const checkRoot =
  (await query('project.read', { project_id: checkId })).project?.roots?.[0] ?? checkRepo;
await call(
  'project.gate.set',
  {
    project_id: checkId,
    root: checkRoot,
    commands: [{ name: 'pass-step', argv: ['sh', '-c', 'exit 0'] }],
  },
  (await query('board', { project_id: checkId })).projects.find((p) => p.id === checkId).revision,
);
const checkMain = await call('session.create', {
  project_id: checkId,
  runtime: 'fixture',
  purpose: 'conductor',
  input: `${CHECK}-main\nfixture-script\n${JSON.stringify([
    {
      tool: {
        name: 'write_plan',
        arguments: {
          milestones: [
            {
              id: 'x',
              title: K.x,
              checks: [{ name: 'flag-step', argv: ['sh', '-c', `test -f '${FLAG}'`] }],
            },
            { id: 'y', title: K.y },
          ],
          items: [
            { id: 'p', title: `check-p-${stamp}`, milestone: 'x' },
            { id: 'q', title: `check-q-${stamp}`, milestone: 'y' },
          ],
        },
      },
    },
    spawnFor('p', K.writer, [
      { write: { path: 'src/check.ts', text: `export const check = ${stamp};\n` } },
      { commit: `check ${stamp}` },
      { say: 'done' },
    ]),
    { say: 'ok' },
  ])}`,
});
const checkView = () => query('project.plan', { project_id: checkId });
const checkStates = async () => (await checkView()).plan?.milestones.map((m) => m.state);
const checkWriter = await poll(async () => {
  const all = await query('session.list', { project_id: checkId });
  const main = all.find((x) => x.id === checkMain.id);
  const w = all.find((x) => x.title === K.writer);
  return (
    main?.last_turn &&
    !['queued', 'running'].includes(main.last_turn.state) &&
    w?.last_turn?.state === 'completed' &&
    w
  );
}, 60_000);
await poll(async () => {
  const p = (await checkView()).plan?.items.find((i) => i.id === 'p');
  return p?.gate_runs.length > 0 && p.status === 'ready';
}, 60_000);
await call(
  'session.merge',
  { session_id: checkWriter?.id },
  (await query('board', { project_id: checkId })).sessions.find((x) => x.id === checkWriter?.id)
    ?.revision,
);
const failedRun = await poll(
  async () => JSON.stringify(await checkStates()) === JSON.stringify(['check_failed', 'locked']),
  90_000,
);
const xView = (await checkView()).plan?.milestones[0];
check(
  '项落地后 daemon 在临时 worktree 跑里程碑的验收命令，flag 不在时失败，下一个仍锁定',
  failedRun && xView?.check?.failed === 'flag-step',
  { states: await checkStates(), check: xView?.check, run: xView?.check_run },
);
await page.click({ role: 'button', name: '项目', exact: true });
const xName = await poll(async () => {
  const n = (await msNames())[0];
  return n?.startsWith(`里程碑 ${K.x}，检查失败`) && n.includes('flag-step') && n;
}, 20_000);
check('画布上第一个里程碑写出检查失败和失败的命令', xName, await msNames());
const nodeAction = (label) =>
  page.evaluate(`(() => {
    const node = [...document.querySelectorAll('section[aria-label="计划"] .react-flow__node-milestone')].find((e) => (e.getAttribute('aria-label') ?? '').startsWith(${JSON.stringify(`里程碑 ${K.x}，`)}));
    const button = node && [...node.querySelectorAll('button')].find((b) => b.textContent.trim().endsWith(${JSON.stringify(label)}));
    if (!button) return false;
    button.click();
    return true;
  })()`);
check('节点上有 "看日志"', await nodeAction('看日志'));
const log = await poll(() =>
  page
    .evaluate(
      `[...document.querySelectorAll('[role=dialog]')].find((d) => d.getClientRects().length)?.innerText ?? ''`,
    )
    .then((t) => t.includes('flag-step') && t),
);
check('日志里有失败的那条命令', log, log);
result.checkShot = await page.screenshot(`${result.id}-check-log`);
await page.evaluate(
  `(document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
);
writeFileSync(FLAG, 'on\n');
await poll(
  () =>
    page.evaluate(
      `![...document.querySelectorAll('[role=dialog]')].some((d) => d.getClientRects().length)`,
    ),
  5_000,
);
check('节点上有 "重跑"', await nodeAction('重跑'));
const rechecked = await poll(
  async () => JSON.stringify(await checkStates()) === JSON.stringify(['done', 'open']),
  90_000,
);
check('flag 补上后重跑通过，第一个完成，第二个解锁', rechecked, await checkStates());
const yOpen = await poll(async () => {
  const n = await msNames();
  return n[1] === `里程碑 ${K.y}，进行中` && n;
}, 20_000);
check('画布上第二个里程碑变成进行中', yOpen, await msNames());
rmSync(FLAG, { force: true });

result.errors = await errors();
console.log(JSON.stringify(result, null, 2));
page.close();
