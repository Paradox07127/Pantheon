import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeModel } from '@pantheon/protocol';
import { find, HookHost, mount, nodes, text, unmountAll } from './web-hook-host.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
import { ModelMenu, type ModelChoice } from '@/screens/sessions/parts';
import { zh } from './i18n-setup.js';

const model = (id: string): RuntimeModel => ({
  id,
  label: `label of ${id}`,
  permission_modes: ['plan', 'ask', 'auto_edit'],
  efforts: ['low', 'high'],
  default_effort: 'low',
  default: false,
});

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const onClaude: ModelChoice = { runtime: 'claude', backend: null, model: 'opus', effort: 'low' };

function menu(props: Partial<Parameters<typeof ModelMenu>[0]> = {}) {
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
  return mount(() =>
    ModelMenu({
      runtimes: ['claude', 'codex', 'gemini'],
      models: {
        claude: { state: 'ready', models: [model('opus'), model('sonnet')] },
        codex: { state: 'loading' },
        gemini: { state: 'ready', models: [model('gemini-pro')] },
      },
      value: onClaude,
      onChange: vi.fn(),
      mode: 'ask',
      unavailable: { gemini: '未安装' },
      ...props,
    }),
  );
}

const runtimeRow = (h: HookHost<any>, runtime: string) =>
  find(
    find(h.value, (n) => n.props['aria-label'] === zh('sessions.composer.runtime')),
    (n) => n.props.value === runtime && typeof n.props.onClick === 'function',
  );
const count = (row: any) => nodes(row).find((n) => n.props.className === 'cp-mmn');

describe('session model menu', () => {
  it('ends each provider row with its model count, or why it cannot start', () => {
    const h = menu();
    expect(text(count(runtimeRow(h, 'claude')))).toBe('2');
    // The list is still being read: no count yet.
    expect(count(runtimeRow(h, 'codex'))).toBeUndefined();
    expect(text(count(runtimeRow(h, 'gemini')))).toBe('未安装');
  });
});

describe('session model menu capabilities', () => {
  const onModels = (models: RuntimeModel[], props: Partial<Parameters<typeof ModelMenu>[0]> = {}) =>
    menu({ models: { claude: { state: 'ready', models } }, runtimes: ['claude'], ...props });
  const modeItems = (h: HookHost<any>) =>
    nodes(find(h.value, (n) => n.props['aria-label'] === zh('sessions.composer.permissionMode')))
      .filter((n) => n.props.className === 'cp-sgi')
      .map((n) => [n.props.value, text(n)]);
  const fastItem = (h: HookHost<any>) =>
    nodes(h.value).find((n) => n.props['aria-label'] === zh('sessions.composer.fastMode'));

  it("offers the picked model's permission modes, else the runtime's when it lists none", () => {
    const listed = onModels([
      { ...model('opus'), permission_modes: ['plan', 'ask', 'auto_edit', 'auto'] },
    ]);
    expect(modeItems(listed)).toEqual([
      ['plan', zh('sessions.model.mode.plan')],
      ['ask', zh('sessions.model.mode.ask')],
      ['auto_edit', zh('sessions.model.mode.autoEdit')],
      ['auto', zh('sessions.model.mode.auto')],
    ]);
    const none = onModels([{ ...model('opus'), permission_modes: [] }]);
    expect(modeItems(none).map(([value]) => value)).toEqual(['ask', 'auto_edit', 'plan']);
  });

  it('offers the fast mode switch only for a model with fast mode when the caller gives one', () => {
    const fast = { ...model('opus'), fast: true as const };
    expect(fastItem(onModels([fast], { fast: { on: false } }))).toBeDefined();
    expect(fastItem(onModels([fast]))).toBeUndefined();
    expect(fastItem(onModels([model('opus')], { fast: { on: false } }))).toBeUndefined();
  });

  it('lists the reasoning efforts the picked model reports', () => {
    const h = onModels([{ ...model('opus'), efforts: ['low', 'max', 'ultra'] }]);
    expect(
      nodes(find(h.value, (n) => n.props['aria-label'] === zh('sessions.composer.effort')))
        .filter((n) => n.props.className === 'cp-sgi')
        .map((n) => [n.props.value, text(n)]),
    ).toEqual([
      ['low', zh('sessions.model.effort.low')],
      ['max', zh('sessions.model.effort.max')],
      ['ultra', zh('sessions.model.effort.ultra')],
    ]);
  });
});
