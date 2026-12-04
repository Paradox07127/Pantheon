import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { command, USER_PRINCIPAL_ID } from '@pantheon/protocol';
import { open } from '../page.mjs';

const started = Date.now();
const { run, page, query, call, poll, errors, names, newProject } = await open(process.argv[2], {
  ms: 95_000,
});
const result = { id: 'project.bot-delivery', checks: [] };
const check = (what, ok, got) => result.checks.push({ what, ok: Boolean(ok), got });
// run.mjs 在 180 秒时结束驱动，所有等待共用这一个期限。
const deadline = started + 170_000;
const until = (fn, ms = 30_000) => poll(fn, Math.max(500, Math.min(ms, deadline - Date.now())));
const need = async (what, fn, ms) => {
  const value = await until(fn, ms);
  if (!value || (Array.isArray(value) && !value.length)) throw new Error(`Timed out: ${what}`);
  return value;
};
const button = (name) => ({ role: 'button', name, exact: true });
const tool = (name, args) => ({ tool: { name, arguments: args } });
const stamp = Date.now();
const node = process.execPath;
const manifest = (test) =>
  JSON.stringify({ name: 'bot-delivery-fixture', private: true, scripts: { test } }, null, 2) +
  '\n';
const { project_id, repo } = await newProject(`bot-delivery-${stamp}`, {
  'README.md': '# Temporary bot delivery repository\n',
  'package.json': manifest('node verify.mjs'),
  'verify.mjs':
    "import { strictEqual } from 'node:assert';\nimport { readFileSync } from 'node:fs';\nstrictEqual(readFileSync('answer.txt', 'utf8').trim(), '42');\n",
  'answer.txt': '0\n',
});
const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env }).trim();
const commitOf = (ref) => {
  try {
    return git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
  } catch {
    return null;
  }
};
const board = () => query('board', { project_id });
const projectRevision = async () =>
  (await board()).projects.find((p) => p.id === project_id).revision;
const ROOT = (await board()).projects.find((p) => p.id === project_id).roots[0];
// 机器人落地时 package.json 是门禁文件，因为门禁命令是 npm(packages/control/src/landing.ts 的 botGateFiles)。
await call(
  'project.gate.set',
  {
    project_id,
    root: ROOT,
    commands: [{ name: 'npm test', argv: [path.join(path.dirname(node), 'npm'), 'test'] }],
  },
  await projectRevision(),
);
const idle = async (sessionId) => {
  const turns = (await board()).session_turns.filter((t) => t.session_id === sessionId);
  return turns.length > 0 && turns.every((t) => !['queued', 'running'].includes(t.state));
};
const events = async (params) => {
  const all = [];
  for (let after = 0; ;) {
    const page = await query('events', { ...params, after: String(after), limit: '2000' });
    if (!page.events.length) return all;
    all.push(...page.events);
    after = page.events.at(-1).sequence;
  }
};
const payload = (event) =>
  typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload;
const db = new DatabaseSync(path.join(run.workspace, 'state', 'control.sqlite'), {
  readOnly: true,
});
// 命令的发起者只记在 inbox 的键里：<principal>:command:<command_id>。
const commandsOf = (principal, afterRow) =>
  db
    .prepare(
      'SELECT rowid AS row, source_key AS key FROM inbox WHERE source_key LIKE ? AND rowid > ? ORDER BY rowid',
    )
    .all(`${principal}:command:%`, afterRow);

const conductor = await call('session.create', {
  project_id,
  runtime: 'fixture',
  purpose: 'conductor',
  input: `verify-bot-delivery-main-${stamp}\nfixture-script\n${JSON.stringify([{ say: 'ok' }])}`,
});
await until(() => idle(conductor.id));
await call(
  'project.resident.set',
  { project_id, session_id: conductor.id },
  await projectRevision(),
);
const SHIP = `ship${stamp}`;
await call('bot.create', {
  project_id,
  template: 'delivery',
  name: SHIP,
  function: 'Carries a piece of work from a branch to a landed commit',
  runtime: 'fixture',
  wake: { max_turns_per_day: 12, min_interval_seconds: 5 },
});
const bots = await need('project.bots lists the coordinator and the delivery bot', async () => {
  const { bots } = await query('project.bots', { project_id });
  return bots.length === 2 && bots.some((b) => b.default) && bots.some((b) => b.name === SHIP)
    ? bots
    : null;
});
const coord = bots.find((b) => b.default);
const ship = bots.find((b) => b.name === SHIP);
await until(() => idle(ship.session_id));
check(
  '前置：项目有默认协调 bot 和用 delivery 模板建的交付 bot',
  coord && ship?.capabilities.includes('land'),
  bots,
);

// 协调 bot 用自己会话的凭据发言，代替它在这一步的推理；不经过用户。
const asCoordinator = async (text, deliveryId) => {
  await until(() => idle(coord.session_id));
  const token = readFileSync(
    path.join(run.workspace, 'state', 'session-tokens', coord.session_id),
    'utf8',
  ).trim();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const { principal } = await (
    await fetch(`${run.daemon_url}/v1/session-principal`, { headers })
  ).json();
  const response = await fetch(`${run.daemon_url}/v1/commands`, {
    method: 'POST',
    headers,
    body: JSON.stringify(
      command(principal.id, 'channel.post', {
        project_id,
        text,
        ...(deliveryId && { delivery_id: deliveryId }),
      }),
    ),
  });
  const data = await response.json();
  if (response.status !== 200 || data.receipt?.error)
    throw new Error(`channel.post as ${coord.name}: ${JSON.stringify(data).slice(0, 400)}`);
  return data.receipt;
};
const shipMessages = [];
const toShip = async (note, steps, deliveryId) => {
  await until(() => idle(ship.session_id));
  const message = await asCoordinator(
    `@${SHIP} ${note}\nfixture-script\n${JSON.stringify(steps)}`,
    deliveryId,
  );
  shipMessages.push({
    note,
    hop: message.hop,
    delivered_to: message.delivered_to,
    skipped: message.skipped,
  });
  if (!message.delivered_to.includes(ship.id))
    throw new Error(`${note}: not delivered to ${SHIP} ${JSON.stringify(message.skipped)}`);
  return message;
};
const BOX = { role: 'textbox', name: '发给 bot 的消息', exact: true };
const postInDrawer = async (text) => {
  await page.fill(BOX, text);
  await page.press('Enter', ['Meta']);
  return need('the user message in project.channel', async () =>
    (await query('project.channel', { project_id })).messages.find(
      (m) => m.text === text && m.author.kind === 'user',
    ),
  );
};
// 用户消息里不能有 @，否则它会送给被点名的 bot;JSON 里写成 @。
const userScript = (steps) => JSON.stringify(steps).replaceAll('@', '\\u0040');
const writerOf = (title) =>
  until(async () =>
    (await query('session.list', { project_id })).find(
      (s) =>
        s.spawned_by?.session_id === ship.session_id &&
        s.title === title &&
        s.last_turn?.state === 'completed',
    ),
  );
const deliveryNamed = (title) =>
  need(`delivery ${title}`, async () =>
    (await query('project.deliveries', { project_id })).find((v) => v.delivery.title === title),
  );
const read = (id) => query('delivery.read', { delivery_id: id });
const reach = (what, id, pred, ms = 40_000) =>
  need(
    what,
    async () => {
      const view = await read(id);
      return pred(view) && view;
    },
    ms,
  );
const failure = [
  tool('review_finding', {
    location: 'answer.txt:1',
    quote: '41',
    evidence: 'answer.txt holds 41',
    impact: 'The answer is one short of 42',
    blocking: true,
    reproduction: 'Read answer.txt',
  }),
  tool('review_verdict', { verdict: 'fail', summary: 'The answer must be 42' }),
];
const pass = [
  tool('review_verdict', { verdict: 'pass', summary: 'The change meets the contract' }),
];
const writerTurn = (file, text, message, review) => [
  { write: { path: file, text } },
  { commit: `${message}\nfixture-script\n${JSON.stringify(review)}` },
  { say: 'Committed' },
];
const landSteps = (view, extra = {}) =>
  tool('land_delivery', {
    delivery_id: view.delivery.id,
    root: ROOT,
    branch: view.delivery.branch,
    expected_head: view.head_sha,
    expected_target: view.target_sha,
    expected_contract_version: view.delivery.contract.version,
    ...extra,
  });

try {
  // 一、用户在频道里写下目标，之后不再按任何按钮。
  const T1 = `Answer is 42 ${stamp}`;
  const B1 = `bot-answer-${stamp}`;
  const WRITER1 = `verify-bot-writer-${stamp}`;
  const assignOne = [
    tool('spawn_session', {
      runtime: 'fixture-writer',
      branch: B1,
      permission_mode: 'auto_edit',
      input: `${WRITER1}\nfixture-script\n${JSON.stringify([{ say: 'Ready' }])}`,
      reason: 'A writer for the answer delivery',
    }),
  ];
  const coordinatorOne = [
    tool('channel_post', {
      text: `@${SHIP} The user wants answer.txt to hold 42. Start a writer on ${B1}.\nfixture-script\n${JSON.stringify(assignOne)}`,
    }),
  ];
  await page.click(button('项目'));
  await page.click(button('频道'));
  const goal = await postInDrawer(
    `Please make answer.txt hold 42 ${stamp}\nfixture-script\n${userScript(coordinatorOne)}`,
  );
  check(
    '不点名的目标消息只送到默认协调 bot(project.channel 的 delivered_to)',
    goal.mentions.length === 0 && JSON.stringify(goal.delivered_to) === JSON.stringify([coord.id]),
    { mentions: goal.mentions, delivered_to: goal.delivered_to },
  );
  const goalRow = db
    .prepare(
      "SELECT rowid AS row FROM inbox WHERE source_key LIKE ? AND json_extract(receipt,'$.id')=?",
    )
    .get(`${USER_PRINCIPAL_ID}:command:%`, goal.id)?.row;

  const assigned = await need('the coordinator assigns the delivery bot', async () =>
    (await query('project.channel', { project_id })).messages.find(
      (m) => m.author.bot_id === coord.id && m.mentions.includes(ship.id),
    ),
  );
  check(
    '协调 bot 在自己的回合里把活派给交付 bot',
    assigned.delivered_to.includes(ship.id) && assigned.hop === 1,
    { delivered_to: assigned.delivered_to, hop: assigned.hop },
  );
  const writer = await need('the writer session on its branch', async () => {
    const session = await writerOf(WRITER1);
    return session && commitOf(`refs/heads/${B1}`) && session;
  });
  check(
    '交付 bot 起了 fixture-writer 写手，新分支已建',
    writer.runtime === 'fixture-writer' &&
      commitOf(`refs/heads/${B1}`) === git('rev-parse', 'main'),
    { session: writer.id, runtime: writer.runtime, branch: B1 },
  );

  await toShip(`Branch ${B1} is ready; open the delivery.`, [
    tool('create_delivery', {
      root: ROOT,
      branch: B1,
      target_branch: 'main',
      title: T1,
      writer: 'fixture-writer',
      reviewer: 'fixture',
      criteria: ['answer.txt holds 42', 'npm test passes'],
    }),
  ]);
  const created = await deliveryNamed(T1);
  const d1 = created.delivery.id;
  check('交付 bot 建了交付并成为它的主人', created.delivery.owner_bot_id === ship.id, {
    owner: created.delivery.owner_bot_id,
  });

  await toShip(
    'Sign the contract and send the writer to work.',
    [
      tool('accept_contract', {
        delivery_id: d1,
        version: created.delivery.contract.version,
        expected_revision: created.delivery.revision,
      }),
      tool('message_session', {
        session_id: writer.id,
        text: `Delivery ${d1}: set answer.txt to 42 and commit.\nfixture-script\n${JSON.stringify(writerTurn('answer.txt', '41\n', 'Writer sets the answer', failure))}`,
      }),
    ],
    d1,
  );
  const first = await reach(
    'the first writer commit',
    d1,
    (v) => v.stage === 'review' && v.head_sha !== v.base_sha,
  );
  check(
    '交付 bot 签了合同(签字的是它的会话),写手提交了第一版',
    first.delivery.contract.accepted?.by === `session:${ship.session_id}` &&
      git('show', `${first.head_sha}:answer.txt`) === '41',
    { accepted: first.delivery.contract.accepted, head: first.head_sha },
  );

  await toShip(
    'The writer committed; queue the review.',
    [
      tool('queue_review', {
        delivery_id: d1,
        base_sha: first.base_sha,
        head_sha: first.head_sha,
        contract_version: first.delivery.contract.version,
      }),
    ],
    d1,
  );
  const rejected = await reach('the failed review', d1, (v) => v.stage === 'fix');
  const failedReview = rejected.reviews.find((r) => r.head_sha === first.head_sha);
  check(
    '第二个 fixture 运行时审查第一版，给出阻塞意见并退回写手',
    failedReview?.runtimes[0] === 'fixture' &&
      failedReview.verdicts[0]?.verdict === 'fail' &&
      failedReview.blocking_findings === 1 &&
      rejected.next_actor === 'fixture-writer',
    failedReview,
  );

  await toShip(
    `Review ${failedReview.id} failed; send the finding back to the writer.`,
    [
      tool('message_session', {
        session_id: writer.id,
        text: `Review ${failedReview.id} of delivery ${d1}: the answer is one short of 42. Fix it and commit.\nfixture-script\n${JSON.stringify(writerTurn('answer.txt', '42\n', 'Writer fixes the answer', pass))}`,
      }),
    ],
    d1,
  );
  const second = await reach(
    'the rework commit',
    d1,
    (v) => v.stage === 'review' && v.head_sha !== first.head_sha,
  );
  const writerTurns = (await board()).session_turns.filter((t) => t.session_id === writer.id);
  check(
    '返工回到同一个写手会话，新提交接在第一版之后',
    git('rev-parse', `${second.head_sha}^`) === first.head_sha &&
      writerTurns.length === 3 &&
      (await query('session.list', { project_id })).filter(
        (s) => s.spawned_by?.session_id === ship.session_id,
      ).length === 1,
    { head: second.head_sha, writer_turns: writerTurns.length },
  );

  await toShip(
    'The writer fixed it; queue the review again.',
    [
      tool('queue_review', {
        delivery_id: d1,
        base_sha: second.base_sha,
        head_sha: second.head_sha,
        contract_version: second.delivery.contract.version,
      }),
    ],
    d1,
  );
  const ready = await reach('the passing review', d1, (v) => v.stage === 'land' && v.can_land);
  check(
    '第二次审查通过，交付可落地',
    ready.reviews.find((r) => r.head_sha === second.head_sha)?.complete_pass === true,
    ready.reviews.map((r) => [r.head_sha, r.verdicts.map((v) => v.verdict)]),
  );

  await toShip(
    'The review passed; land it.',
    [
      landSteps(ready),
      tool('channel_post', {
        delivery_id: d1,
        progress: true,
        text: `Landing ${B1} through the gate`,
      }),
    ],
    d1,
  );
  const landed = await reach('the landed delivery', d1, (v) => v.stage === 'landed', 60_000);
  const receipt = landed.landings.find((l) => l.state === 'landed');
  const tip = git('rev-parse', 'main');
  check(
    '交付 bot 落地后 main 指向落地记录的 to_sha(git 与 delivery.read 一致)',
    receipt?.to_sha === tip &&
      receipt.head_sha === second.head_sha &&
      git('show', 'main:answer.txt') === '42' &&
      receipt.gate_results[0]?.exit_code === 0,
    { tip, receipt },
  );
  const landing1 = await query('project.landing.read', { landing_id: receipt?.id ?? '' });
  check('这次落地记在交付 bot 名下', (landing1.landing ?? landing1).bot_id === ship.id, {
    bot_id: (landing1.landing ?? landing1).bot_id,
  });
  const byUser = commandsOf(USER_PRINCIPAL_ID, goalRow ?? Infinity);
  const byShip = commandsOf(`session:${ship.session_id}`, goalRow ?? Infinity);
  check(
    '目标消息之后到落地，没有一条命令来自用户 principal(inbox 的发起者键)',
    goalRow !== undefined && byUser.length === 0 && byShip.length >= 7,
    { goal_row: goalRow, user: byUser.map((r) => r.key), ship_commands: byShip.length },
  );

  // 二、改了门禁脚本的交付停在用户那里。
  const T2 = `Stricter test script ${stamp}`;
  const B2 = `bot-gate-${stamp}`;
  const WRITER2 = `verify-bot-gate-writer-${stamp}`;
  const assignTwo = [
    tool('spawn_session', {
      runtime: 'fixture-writer',
      branch: B2,
      permission_mode: 'auto_edit',
      input: `${WRITER2}\nfixture-script\n${JSON.stringify([{ say: 'Ready' }])}`,
      reason: 'A writer for the test script delivery',
    }),
  ];
  const coordinatorTwo = [
    tool('channel_post', {
      text: `@${SHIP} The user wants the test script to report when it passes. Start a writer on ${B2}.\nfixture-script\n${JSON.stringify(assignTwo)}`,
    }),
  ];
  await postInDrawer(
    `Please make npm test say when it passes ${stamp}\nfixture-script\n${userScript(coordinatorTwo)}`,
  );
  const writer2 = await need('the second writer on its branch', async () => {
    const session = await writerOf(WRITER2);
    return session && commitOf(`refs/heads/${B2}`) && session;
  });
  await toShip(`Branch ${B2} is ready; open the delivery.`, [
    tool('create_delivery', {
      root: ROOT,
      branch: B2,
      target_branch: 'main',
      title: T2,
      writer: 'fixture-writer',
      reviewer: 'fixture',
      criteria: ['npm test prints a line when it passes'],
    }),
  ]);
  const created2 = await deliveryNamed(T2);
  const d2 = created2.delivery.id;
  const SCRIPT = 'node verify.mjs && echo verified';
  await toShip(
    'Sign the contract and send the writer to work.',
    [
      tool('accept_contract', {
        delivery_id: d2,
        version: created2.delivery.contract.version,
        expected_revision: created2.delivery.revision,
      }),
      tool('message_session', {
        session_id: writer2.id,
        text: `Delivery ${d2}: change the test script and commit.\nfixture-script\n${JSON.stringify(writerTurn('package.json', manifest(SCRIPT), 'Writer extends the test script', pass))}`,
      }),
    ],
    d2,
  );
  const committed2 = await reach(
    'the test script commit',
    d2,
    (v) => v.stage === 'review' && v.head_sha !== v.base_sha,
  );
  await toShip(
    'The writer committed; queue the review.',
    [
      tool('queue_review', {
        delivery_id: d2,
        base_sha: committed2.base_sha,
        head_sha: committed2.head_sha,
        contract_version: committed2.delivery.contract.version,
      }),
    ],
    d2,
  );
  const ready2 = await reach('the passing review', d2, (v) => v.stage === 'land' && v.can_land);
  const before = git('rev-parse', 'main');
  await toShip('The review passed; land it.', [landSteps(ready2)], d2);
  const blocked = await reach(
    'the blocked bot landing',
    d2,
    (v) => v.landings[0]?.state === 'blocked',
    60_000,
  );
  const blockedRow = await query('project.landing.read', { landing_id: blocked.landings[0].id });
  const blockedLanding = blockedRow.landing ?? blockedRow;
  check(
    '交付 bot 的落地被拒：gate_files_changed,点名 package.json,main 不动',
    blocked.landings[0].reason === 'gate_files_changed' &&
      blockedLanding.bot_id === ship.id &&
      (blockedLanding.conflicts ?? []).includes('package.json') &&
      git('rev-parse', 'main') === before,
    {
      reason: blocked.landings[0].reason,
      conflicts: blockedLanding.conflicts,
      bot_id: blockedLanding.bot_id,
    },
  );

  const toolCalls = async () =>
    (await events({ project_id, session_id: ship.session_id }))
      .filter((e) => e.kind === 'agent.tool.completed')
      .map(payload);
  const refusalsBefore = (await toolCalls()).filter((p) => p.ok === false).length;
  await toShip(
    'The gate refused it; try again allowing the gate change.',
    [landSteps(blocked, { allow_gate_change: true })],
    d2,
  );
  const refused = await need('the refused retry', async () => {
    const failed = (await toolCalls()).filter((p) => p.ok === false);
    return failed.length > refusalsBefore && failed.at(-1);
  });
  await until(() => idle(ship.session_id));
  const after = await read(d2);
  check(
    '交付 bot 带 allow_gate_change 重试被拒，没有新的落地',
    String(refused.output).includes('Refused land_delivery') &&
      after.landings.length === 1 &&
      git('rev-parse', 'main') === before,
    { output: String(refused.output).slice(0, 300), landings: after.landings.length },
  );

  // 用户在"等你"里看到这条，点进交付页落地。
  const ROW = `${T2}落地受阻，请查看回执。`;
  await need('needs_you.list has the blocked delivery', async () =>
    (await query('needs_you.list')).items.find(
      (i) => i.delivery_id === d2 && i.delivery_attention === 'landing_blocked',
    ),
  );
  const uiRow = db.prepare('SELECT max(rowid) AS row FROM inbox').get().row;
  const trigger = await need('the needs-you button in the title bar', () =>
    page.evaluate(
      `[...document.querySelectorAll('button.tbe-wait')].find((b) => b.getClientRects().length)?.getAttribute('aria-label') ?? null`,
    ),
  );
  await page.click(button(trigger));
  const row = await until(
    async () => (await names(T2)).some((c) => c.role === 'button' && c.name === ROW),
    10_000,
  );
  check('"等你"弹层里有这条交付，名字是交付标题加"落地受阻"', row, await names(T2));
  await page.click(button(ROW));
  await page.waitFor(
    `!!document.querySelector('article[aria-label=${JSON.stringify(T2)}]')`,
    'the delivery page of the blocked delivery',
  );
  await page.click(button('运行门禁并落地'));
  await page.click(button('确认落地'));
  const landed2 = await reach('the user landing', d2, (v) => v.stage === 'landed', 60_000);
  const receipt2 = landed2.landings.find((l) => l.state === 'landed');
  const userLanding = await query('project.landing.read', { landing_id: receipt2?.id ?? '' });
  const tip2 = git('rev-parse', 'main');
  check(
    '用户从交付页落地，main 前进到落地记录的 to_sha',
    receipt2?.to_sha === tip2 &&
      tip2 !== before &&
      JSON.parse(git('show', 'main:package.json')).scripts.test === SCRIPT &&
      !(userLanding.landing ?? userLanding).bot_id,
    { tip: tip2, receipt: receipt2 },
  );
  check(
    '对照组：同样读 inbox,用户在界面上的落地记为用户 principal 的命令',
    commandsOf(USER_PRINCIPAL_ID, uiRow).length > 0,
    commandsOf(USER_PRINCIPAL_ID, uiRow).map((r) => r.key),
  );
  result.evidence = {
    deliveries: [d1, d2],
    writer_sessions: [writer.id, writer2.id],
    target: { before_first: created.target_sha, after_first: tip, after_second: tip2 },
    ship_messages: shipMessages,
  };
} catch (error) {
  check(`驱动停在：${error.message}`.slice(0, 300), false, {
    ship_messages: shipMessages,
    ship_errors: (await events({ project_id, session_id: ship.session_id }))
      .filter((e) => e.kind === 'agent.turn.completed' || e.kind === 'agent.tool.completed')
      .map(payload)
      .filter((p) => p.error || p.ok === false)
      .map((p) => String(p.error ?? p.output).slice(0, 300))
      .slice(-4),
  });
}
db.close();
result.shot = await page.screenshot(result.id);
result.errors = await errors();
console.log(JSON.stringify(result, null, 2));
page.close();
