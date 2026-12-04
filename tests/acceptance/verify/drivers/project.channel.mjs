import { open } from '../page.mjs';
import { scanOverflow } from '../overflow.mjs';
const { page, query, call, errors, poll, names, newProject } = await open(process.argv[2], {
  ms: 300_000,
});
const result = { id: 'project.channel', checks: [] };
const check = (what, ok, got) => result.checks.push({ what, ok: Boolean(ok), got });
const button = (name) => ({ role: 'button', name, exact: true });
const BOX = { role: 'textbox', name: '发给 bot 的消息', exact: true };

// 前置：独立项目、fixture 主 agent 设常驻(daemon 给它建默认协调 bot)、bot.create 一个交付 bot。
const stamp = Date.now();
const { project_id } = await newProject(`verify-channel-${stamp}`, {
  'README.md': '# project channel\n',
  'src/index.ts': 'export const answer = 42;\n',
  'package.json': '{ "name": "project-channel-fixture", "private": true }\n',
});
const idleTurns = async (sessionId) => {
  const turns = (await query('board', { project_id })).session_turns.filter(
    (t) => t.session_id === sessionId,
  );
  return turns.length && turns.every((t) => !['queued', 'running'].includes(t.state)) && turns;
};
const MAIN = `verify-channel-main-${stamp}`;
const conductor = await call('session.create', {
  project_id,
  runtime: 'fixture',
  purpose: 'conductor',
  input: `${MAIN}\nfixture-script\n${JSON.stringify([{ say: 'ok' }])}`,
});
check('前置：主 agent 空闲', await poll(() => idleTurns(conductor.id), 30_000), conductor.id);
const revision = (await query('board', { project_id })).projects.find(
  (p) => p.id === project_id,
).revision;
await call('project.resident.set', { project_id, session_id: conductor.id }, revision);
const SHIP = `ship${stamp}`;
const SHIP_FN = `Lands deliveries for verify ${stamp}`;
await call('bot.create', {
  project_id,
  template: 'delivery',
  name: SHIP,
  function: SHIP_FN,
  runtime: 'fixture',
});
const seeded = await poll(async () => {
  const { bots } = await query('project.bots', { project_id });
  return bots.length === 2 && bots.some((b) => b.default) && bots.some((b) => b.name === SHIP)
    ? bots
    : null;
}, 20_000);
check('前置：project.bots 有默认协调 bot 和交付 bot', seeded, seeded);
const coord = seeded?.find((b) => b.default);
const ship = seeded?.find((b) => b.name === SHIP);
if (ship?.session_id)
  check('前置：交付 bot 会话空闲', await poll(() => idleTurns(ship.session_id), 30_000));

// 1. 打开项目页 → 点"频道" → 抽屉；bot 列表等于 project.bots。
await page.click(button('项目'));
await page.click(button('频道'));
const DRAWER = `[...document.querySelectorAll('section.ch-panel[aria-label="频道"]')].find((s) => s.getClientRects().length)`;
await page.waitFor(`!!${DRAWER}`, 'channel drawer');
const expanded = await page.evaluate(
  `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '频道' && b.getClientRects().length)?.getAttribute('aria-expanded')`,
);
check('"频道"按钮 aria-expanded=true', expanded === 'true', expanded);
const roster = () =>
  page.evaluate(`[...(${DRAWER})?.querySelectorAll('li.ch-bot') ?? []].map((li) => ({
    name: li.querySelector('.ch-bot-name')?.textContent.trim(),
    fn: li.querySelector('.ch-bot-fn')?.textContent.trim() ?? null,
    default: [...li.querySelectorAll('.ch-bot-head .chip')].some((c) => c.textContent.trim() === '默认'),
    caps: [...li.querySelectorAll('.ch-caps li')].map((c) => c.textContent.trim()),
  }))`);
const want = (bots) =>
  JSON.stringify(bots.map((b) => ({ name: b.name, fn: b.function ?? null, default: !!b.default })));
const got = (rows) =>
  JSON.stringify(rows.map(({ name, fn, default: d }) => ({ name, fn, default: d })));
const shownBots = await poll(async () => {
  const rows = await roster();
  return seeded && got(rows) === want(seeded) && rows;
});
check('bot 列表的名字、功能、默认标记等于 project.bots', shownBots, {
  ui: await roster(),
  daemon: seeded && JSON.parse(want(seeded)),
});
check(
  'bot 列表的能力条数等于 project.bots 的 capabilities',
  Array.isArray(shownBots) &&
    shownBots.every((row, i) => row.caps.length === seeded[i].capabilities.length),
  Array.isArray(shownBots) && shownBots.map((r) => r.caps),
);
check(
  '对照组：bot 列表不等于多一个假 bot 的列表',
  got(await roster()) !== want([...(seeded ?? []), { name: `ghost${stamp}` }]),
);
const menuItems = async (name) => {
  await page.click(button(`${name} 的操作`));
  const items = await poll(async () =>
    (await names('')).filter((c) => c.role === 'menuitem').map((c) => c.name),
  );
  await page.press('Escape');
  await poll(async () => !(await names('')).some((c) => c.role === 'menuitem'), 3000);
  return items;
};
const coordItems = coord ? await menuItems(coord.name) : [];
check(
  '默认 bot 的菜单有"编辑"、没有"删除"',
  coordItems.includes('编辑') && !coordItems.includes('删除'),
  coordItems,
);
const shipItems = await menuItems(SHIP);
check('对照组：交付 bot 的菜单有"删除"', shipItems.includes('删除'), shipItems);
check('关掉 bot 菜单后抽屉还开着', await page.evaluate(`!!${DRAWER}`));

// 2. 输入 @ → 补全 → 键盘选交付 bot → 写一句 → ⌘Enter 发送。
const options = () =>
  page.evaluate(`[...document.querySelectorAll('ul[role=listbox][aria-label="可提及的 bot"] [role=option]')]
    .filter((o) => o.getClientRects().length)
    .map((o) => ({ name: o.textContent.trim(), on: o.getAttribute('aria-selected') === 'true' }))`);
const boxValue = () =>
  page.evaluate(
    `[...document.querySelectorAll('textarea[aria-label="发给 bot 的消息"]')].find((t) => t.getClientRects().length)?.value`,
  );
const clearBox = async () => {
  await page.click(BOX);
  await page.press('a', ['Meta']);
  await page.press('Backspace');
};
await page.fill(BOX, '@');
const listed = await poll(async () => {
  const opts = await options();
  return opts.length >= 2 && opts;
});
check(
  '输入 @ 后补全列表列出两个 bot 名',
  Array.isArray(listed) && seeded && seeded.every((b) => listed.some((o) => o.name === b.name)),
  listed,
);
for (let i = 0; i < 8; i++) {
  if ((await options()).find((o) => o.on)?.name === SHIP) break;
  await page.press('ArrowDown');
}
const highlighted = (await options()).find((o) => o.on)?.name;
check('方向键把高亮移到交付 bot', highlighted === SHIP, highlighted);
await page.press('Enter');
const picked = await poll(async () => ((await boxValue()) === `@${SHIP} ` ? true : null), 3000);
check('Enter 选中后输入框是 "@交付bot "', picked, await boxValue());
check('选中后补全列表关闭', (await options()).length === 0, await options());
const MENTION_TEXT = `please land it ${stamp}`;
await page.send('Input.insertText', { text: MENTION_TEXT });
const FIRST = `@${SHIP} ${MENTION_TEXT}`;
check('输入框是完整消息', (await boxValue()) === FIRST, await boxValue());
await page.press('Enter', ['Meta']);
const channelMsg = (text) =>
  poll(async () =>
    (await query('project.channel', { project_id })).messages.find((m) => m.text === text),
  );
const first = await channelMsg(FIRST);
check('project.channel 读回 @ 消息，作者是 user', first?.author?.kind === 'user', first);
check(
  'mentions 只有交付 bot',
  JSON.stringify(first?.mentions) === JSON.stringify([ship?.id]),
  first?.mentions,
);
check(
  'delivered_to 只有交付 bot',
  JSON.stringify(first?.delivered_to) === JSON.stringify([ship?.id]),
  first?.delivered_to,
);
check(
  '对照组：delivered_to 不含协调 bot',
  first && !first.delivered_to.includes(coord?.id),
  first?.delivered_to,
);
const feedRow = (text) =>
  poll(() =>
    page.evaluate(`(() => {
      const li = [...(${DRAWER})?.querySelectorAll('ol.ch-feed li.ch-msg') ?? []]
        .find((l) => l.querySelector('.ch-tx')?.textContent === ${JSON.stringify(text)});
      return li ? { who: li.querySelector('.ch-who')?.textContent.trim(), author: li.dataset.author } : null;
    })()`),
  );
const firstRow = await feedRow(FIRST);
check('消息流出现这条，作者是"你"', firstRow?.who === '你', firstRow);
check('发送后输入框清空', (await boxValue()) === '', await boxValue());

// 6. 对照组：不存在的 bot 名不出现在补全里；存在的前缀出现。
await page.fill(BOX, `@ghost${stamp}`);
const ghost = await poll(async () => ((await options()).length === 0 ? 'none' : null), 2000);
check('对照组：@不存在的名字 补全列表为空', ghost === 'none', await options());
await page.fill(BOX, `@${SHIP.slice(0, 6)}`);
const prefix = await poll(async () => {
  const opts = await options();
  return opts.length && opts;
}, 3000);
check(
  '按前缀过滤：@ship 前缀只列交付 bot',
  Array.isArray(prefix) && prefix.length === 1 && prefix[0].name === SHIP,
  prefix,
);
await page.press('Escape');
check(
  'Esc 只收起补全，抽屉还开着',
  (await options()).length === 0 && (await page.evaluate(`!!${DRAWER}`)),
);
await clearBox();

// 3. 不点名的消息只送默认协调 bot。
const SECOND = `plain note ${stamp}`;
await page.fill(BOX, SECOND);
await page.press('Enter', ['Meta']);
const second = await channelMsg(SECOND);
check(
  '不点名消息 mentions 为空',
  Array.isArray(second?.mentions) && second.mentions.length === 0,
  second?.mentions,
);
check(
  '不点名消息 delivered_to 只有协调 bot',
  JSON.stringify(second?.delivered_to) === JSON.stringify([coord?.id]),
  second?.delivered_to,
);
const secondRow = await feedRow(SECOND);
check('消息流出现不点名消息，作者是"你"', secondRow?.who === '你', secondRow);

// 4. 新建 blank 模板 bot → 列表多一个；删除 → 确认 → 少一个。
const NEW = `blank${stamp}`;
await page.click(button('新建 bot'));
await page.click({ role: 'combobox', name: '模板', exact: true });
const tplOpts = await poll(() =>
  page.evaluate(
    `[...document.querySelectorAll('[role=option]')].filter((o) => o.getClientRects().length).map((o) => o.textContent.trim())`,
  ),
);
check(
  '模板下拉列出 协调/交付/分诊/空白',
  ['协调', '交付', '分诊', '空白'].every((n) => tplOpts.includes?.(n)),
  tplOpts,
);
await page.click({ role: 'option', name: '空白', exact: true });
const tpl = await poll(
  () =>
    page.evaluate(
      `[...document.querySelectorAll('[role=combobox][aria-label="模板"]')].find((c) => c.getClientRects().length)?.textContent.trim() === '空白'`,
    ),
  3000,
);
check('模板选中"空白"', tpl);
await page.fill({ role: 'textbox', name: '名字', exact: true }, NEW);
await page.fill({ role: 'textbox', name: '功能', exact: true }, `blank bot ${stamp}`);
// 这个项目没有会话默认值：表单默认选第一个可用运行时，直接点"创建"。
const runtimeShown = await poll(() =>
  page.evaluate(
    `[...document.querySelectorAll('form.ch-form [role=combobox][aria-label="运行时"]')].some((c) => c.getClientRects().length && c.textContent.trim())`,
  ),
);
check('新建表单有运行时下拉，且已选中一个', runtimeShown);
await page.click(button('创建'));
const formError = () =>
  page.evaluate(
    `[...document.querySelectorAll('form.ch-form [role=alert]')].map((e) => e.textContent.trim()).join(' ')`,
  );
const firstTry = await poll(async () => {
  const { bots } = await query('project.bots', { project_id });
  if (bots.some((b) => b.name === NEW)) return 'created';
  const text = await formError();
  return text ? `error: ${text}` : null;
}, 20_000);
check('项目没设会话默认值时，表单里点"创建"也能建出 bot', firstTry === 'created', firstTry);
if (firstTry !== 'created') {
  // 之后的检查照常验：给项目设上默认运行时，再点一次"创建"。
  const rev = (await query('board', { project_id })).projects.find(
    (p) => p.id === project_id,
  ).revision;
  await call(
    'project.sessionDefaults.set',
    { project_id, runtime: 'fixture', permission_mode: 'auto_edit' },
    rev,
  );
  await page.click(button('创建'));
}
const grown = await poll(async () => {
  const { bots } = await query('project.bots', { project_id });
  return bots.length === 3 && bots.some((b) => b.name === NEW) && bots;
}, 20_000);
check('创建后 project.bots 多一个', grown, grown && grown.map((b) => b.name));
const made = Array.isArray(grown) ? grown.find((b) => b.name === NEW) : null;
check(
  '新 bot 的功能是填的值、不是默认 bot',
  made?.function === `blank bot ${stamp}` && !made?.default,
  made,
);
const shownGrown = await poll(async () => {
  const rows = await roster();
  return grown && got(rows) === want(grown) && rows;
});
check('界面 bot 列表等于 project.bots(3 个)', shownGrown, await roster());
if (made?.session_id) await poll(() => idleTurns(made.session_id), 30_000);
await page.click(button(`${NEW} 的操作`));
await page.click({ role: 'menuitem', name: '删除', exact: true });
const CONFIRM = { role: 'dialog', name: `删除 ${NEW}？`, exact: true };
await page.waitFor(
  `[...document.querySelectorAll('[role=dialog]')].some((d) => d.getClientRects().length && d.textContent.includes(${JSON.stringify(`删除 ${NEW}？`)}))`,
  'confirm dialog',
);
check('删除前先出确认框', true);
await page.click({ role: 'button', name: '删除', exact: true, within: CONFIRM });
const shrunk = await poll(async () => {
  const { bots } = await query('project.bots', { project_id });
  return bots.length === 2 && !bots.some((b) => b.name === NEW) && bots;
}, 20_000);
check('确认后 project.bots 少一个', shrunk, shrunk && shrunk.map?.((b) => b.name));
const shownShrunk = await poll(async () => {
  const rows = await roster();
  return shrunk && got(rows) === want(shrunk) && rows;
});
check('界面 bot 列表回到 2 个', shownShrunk, await roster());

// 7. 布局：抽屉在视口内，输入框和发送按钮可见，没有溢出。
const box = await page.evaluate(`(() => {
  const d = document.querySelector('.dl-drawer');
  const r = d?.getBoundingClientRect();
  const ta = [...d.querySelectorAll('textarea')].find((t) => t.getClientRects().length)?.getBoundingClientRect();
  const send = [...d.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === '发送')?.getBoundingClientRect();
  const page = document.querySelector('.tb-pg')?.getBoundingClientRect();
  return r && { w: innerWidth, h: innerHeight, drawer: [r.left, r.top, r.right, r.bottom].map(Math.round),
    textarea: ta && [ta.left, ta.top, ta.right, ta.bottom].map(Math.round),
    send: send && [send.left, send.top, send.right, send.bottom].map(Math.round),
    page: page && [page.left, page.top, page.right, page.bottom].map(Math.round) };
})()`);
const inside = (r) => r && r[0] >= 0 && r[1] >= 0 && r[2] <= box.w && r[3] <= box.h;
check(
  '抽屉、输入框、发送按钮都在视口内',
  box && inside(box.drawer) && inside(box.textarea) && inside(box.send),
  box,
);
const overflow = await scanOverflow(page, { within: '.dl-drawer' });
check('抽屉里没有溢出或被截掉的文字', overflow.length === 0, overflow);
result.shot = await page.screenshot(`${result.id}-${box?.w}x${box?.h}`);

// 5. Esc 关抽屉 → 焦点回"频道"按钮；交付和频道互斥。
await page.click(BOX);
await page.press('Escape');
const closed = await poll(async () => !(await page.evaluate(`!!${DRAWER}`)), 3000);
check('Esc 关掉频道抽屉', closed);
const focus = await poll(
  () =>
    page.evaluate(
      `document.activeElement?.tagName === 'BUTTON' && document.activeElement.textContent.trim() === '频道' && document.activeElement.getAttribute('aria-expanded') === 'false'`,
    ),
  3000,
);
check(
  '焦点回到"频道"按钮',
  focus,
  await page.evaluate(`document.activeElement?.outerHTML.slice(0, 160)`),
);
const DELIVERIES = `[...document.querySelectorAll('.dl-drawer')].some((d) => d.getClientRects().length && !d.querySelector('section.ch-panel'))`;
await page.click(button('频道'));
await page.waitFor(`!!${DRAWER}`, 'channel drawer again');
await page.click(button('交付'));
const swapped = await poll(
  async () => (await page.evaluate(DELIVERIES)) && !(await page.evaluate(`!!${DRAWER}`)),
  5000,
);
check('打开"交付"抽屉时频道抽屉关闭', swapped, {
  deliveries: await page.evaluate(DELIVERIES),
  channel: await page.evaluate(`!!${DRAWER}`),
});
await page.click(button('频道'));
const back = await poll(
  async () => (await page.evaluate(`!!${DRAWER}`)) && !(await page.evaluate(DELIVERIES)),
  5000,
);
check('反过来：打开"频道"时交付抽屉关闭', back);
await page.click(button('频道'));
await poll(async () => !(await page.evaluate(`!!${DRAWER}`)), 3000);

result.errors = await errors();
console.log(JSON.stringify(result, null, 2));
page.close();
