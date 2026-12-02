import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';
import type { ShellPrefs } from '@pantheon/protocol';
import { find, mount, named, nodes, text, unmountAll } from './web-hook-host.js';
import { zh } from './i18n-setup.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('../../apps/web/node_modules/zustand/esm/index.mjs', async (actual) =>
  (await import('./web-live-stores.js')).liveStores(actual as never),
);
const toasts = vi.hoisted(() => [] as { title: string; kind?: string }[]);
vi.mock('@/components/Toast', async (actual) => ({
  ...(await actual<object>()),
  toast: (options: { title: string; kind?: string }) => {
    toasts.push(options);
    return '';
  },
}));
import { GeneralPage } from '@/screens/settings/GeneralPage';
import { Row } from '@/screens/settings/parts';

const BUILT_IN = zh('settings.general.voiceEngineBuiltIn');
const CHOOSE = zh('settings.general.voiceEngineChoose');
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const ENGINE = '/Users/me/engines/whisper-engine-with-a-long-name';
const PREFS: ShellPrefs = {
  keep_running_on_close: true,
  show_tray_icon: false,
  tray_icon: 'pantheon',
  app_icon: 'pantheon-travertine',
  voice_input: true,
  voice_engine: null,
  mini_window: false,
};
const SHELL_IDS = [
  'general.keepRunning',
  'general.trayIcon',
  'general.appIcon',
  'general.voiceInput',
  'general.voiceEngine',
];

/** A desktop bridge that keeps the shell settings as the main process would. */
function desk(initial: Partial<ShellPrefs> = {}) {
  let saved: ShellPrefs = { ...PREFS, ...initial };
  const bridge = {
    shellPrefs: vi.fn(async () => ({ ok: true as const, value: saved })),
    setShellPrefs: vi.fn(async (patch: Partial<ShellPrefs>) => {
      saved = { ...saved, ...patch };
      return { ok: true as const, value: saved };
    }),
    chooseVoiceEngine: vi.fn(async (): Promise<any> => ({ ok: true as const, value: null })),
    voiceAvailable: vi.fn(async () => saved.voice_input),
    choose(path: string | null) {
      bridge.chooseVoiceEngine.mockImplementationOnce(async () => {
        if (path !== null) saved = { ...saved, voice_engine: path };
        return { ok: true as const, value: path };
      });
    },
  };
  return bridge;
}

async function shellRows(bridge: ReturnType<typeof desk>) {
  vi.stubGlobal('window', { pantheon: bridge });
  const page = mount(() => GeneralPage());
  const rows = named(page.value, 'ShellRows');
  const h = mount(() => (rows.type as (props: unknown) => ReactNode)(rows.props));
  await h.flush();
  return h;
}
const row = (tree: unknown, id: string) =>
  find(tree as never, (n) => n.type === Row && n.props.settingId === id);
const rowLabels = (tree: unknown) =>
  nodes(tree as never)
    .filter((n) => n.type === Row)
    .map((n) => n.props.label);
const toggle = (tree: unknown, id: string) =>
  find(row(tree, id), (n) => n.type === 'input') as ReactElement<any>;
const buttons = (tree: unknown) =>
  nodes(row(tree, 'general.voiceEngine')).filter((n) => n.type === 'button');
/** The radio buttons of the group named label in the row settingId. */
const engineName = (tree: unknown) =>
  find(row(tree, 'general.voiceEngine'), (n) => n.type === 'span');

describe('general settings of the desktop shell', () => {
  it('shows the five shell settings with their saved values', async () => {
    const bridge = desk();
    const h = await shellRows(bridge);
    expect(bridge.shellPrefs).toHaveBeenCalledTimes(1);
    expect(rowLabels(h.value)).toEqual([
      zh('settings.general.keepRunning'),
      zh('settings.general.trayIcon'),
      zh('settings.general.appIcon'),
      zh('settings.general.voiceInput'),
      zh('settings.general.voiceEngine'),
    ]);
    expect(
      nodes(h.value as never)
        .filter((n) => n.type === Row)
        .map((n) => n.props.settingId),
    ).toEqual(SHELL_IDS);
    expect(toggle(h.value, 'general.keepRunning').props.checked).toBe(true);
    expect(toggle(h.value, 'general.keepRunning').props['aria-label']).toBe(
      zh('settings.general.keepRunning'),
    );
    expect(toggle(h.value, 'general.trayIcon').props.checked).toBe(false);
    expect(toggle(h.value, 'general.voiceInput').props.checked).toBe(true);
    expect(text(engineName(h.value))).toBe(BUILT_IN);
    expect(buttons(h.value).map((b) => text(b))).toEqual([CHOOSE]);
  });

  it('saves only the switch that changed and shows the value the shell returns', async () => {
    const bridge = desk();
    const h = await shellRows(bridge);
    toggle(h.value, 'general.trayIcon').props.onChange({ target: { checked: true } });
    await h.flush();
    expect(bridge.setShellPrefs).toHaveBeenLastCalledWith({ show_tray_icon: true });
    expect(toggle(h.value, 'general.trayIcon').props.checked).toBe(true);
    toggle(h.value, 'general.keepRunning').props.onChange({ target: { checked: false } });
    await h.flush();
    expect(bridge.setShellPrefs).toHaveBeenLastCalledWith({ keep_running_on_close: false });
    toggle(h.value, 'general.voiceInput').props.onChange({ target: { checked: false } });
    await h.flush();
    expect(bridge.setShellPrefs).toHaveBeenLastCalledWith({ voice_input: false });
    expect(toggle(h.value, 'general.voiceInput').props.checked).toBe(false);
    expect(bridge.setShellPrefs).toHaveBeenCalledTimes(3);
  });

  it('lets only the shell pick an engine path, and clears it back to the built-in one', async () => {
    const bridge = desk();
    const h = await shellRows(bridge);
    bridge.choose(null);
    buttons(h.value)[0]!.props.onClick();
    await h.flush();
    expect(bridge.chooseVoiceEngine).toHaveBeenCalledTimes(1);
    expect(text(engineName(h.value))).toBe(BUILT_IN);

    bridge.choose(ENGINE);
    buttons(h.value)[0]!.props.onClick();
    await h.flush();
    expect(text(engineName(h.value))).toBe('whisper-engine-with-a-long-name');

    buttons(h.value)[1]!.props.onClick();
    await h.flush();
    expect(bridge.setShellPrefs).toHaveBeenCalledWith({ voice_engine: null });
    expect(text(engineName(h.value))).toBe(BUILT_IN);
    for (const [patch] of bridge.setShellPrefs.mock.calls)
      expect(typeof patch.voice_engine).not.toBe('string');
  });
});

describe('open at login switch', () => {
  const LABEL = zh('settings.general.openAtLogin');
  async function loginRow(answer: boolean | null) {
    let on = answer;
    const bridge = {
      openAtLogin: vi.fn(async () => ({ ok: true as const, value: on })),
      setOpenAtLogin: vi.fn(async (next: boolean) => {
        on = next;
        return { ok: true as const, value: next };
      }),
    };
    vi.stubGlobal('window', { pantheon: bridge });
    const page = mount(() => GeneralPage());
    const shown = named(page.value, 'OpenAtLoginRow');
    const h = mount(() => (shown.type as (props: unknown) => ReactNode)(shown.props));
    await h.flush();
    return { bridge, h };
  }
  const toggle = (tree: unknown) =>
    find(tree as never, (n) => n.type === 'input' && n.props['aria-label'] === LABEL);

  it('shows the login item the system has, and sets it from the switch', async () => {
    const { bridge, h } = await loginRow(false);
    expect(rowLabels(h.value)).toEqual([LABEL]);
    expect(toggle(h.value).props.checked).toBe(false);
    toggle(h.value).props.onChange({ target: { checked: true } });
    await h.flush();
    expect(bridge.setOpenAtLogin).toHaveBeenCalledWith(true);
    expect(toggle(h.value).props.checked).toBe(true);
  });
});

describe('archive after merge switch', () => {
  const LABEL = zh('settings.general.autoArchiveMerged');
  function app(answer: unknown = { ok: true, value: {} }) {
    const bridge = {
      ...desk(),
      query: vi.fn(async (method: string) =>
        method === 'app.settings'
          ? { ok: true as const, value: { auto_git_init: true, auto_archive_merged: true } }
          : { ok: false as const, error: { code: 'unknown_route', message: method } },
      ),
      command: vi.fn(async () => answer),
    };
    vi.stubGlobal('window', { pantheon: bridge });
    return bridge;
  }
  async function archiveRow() {
    const page = mount(() => GeneralPage());
    const shown = named(page.value, 'AutoArchiveRow');
    const h = mount(() => (shown.type as (props: unknown) => ReactNode)(shown.props));
    await h.flush();
    return h;
  }
  const toggle = (tree: unknown) =>
    find(tree as never, (n) => n.type === 'input' && n.props['aria-label'] === LABEL);
  const alerts = (tree: unknown) => nodes(tree as never).filter((n) => n.props.role === 'alert');

  it('shows the stored value and writes only that field', async () => {
    const bridge = app();
    const h = await archiveRow();
    expect(rowLabels(h.value)).toEqual([LABEL]);
    expect(toggle(h.value).props.checked).toBe(true);
    toggle(h.value).props.onChange({ target: { checked: false } });
    await h.flush();
    expect(bridge.command).toHaveBeenCalledTimes(1);
    expect((bridge.command.mock.calls[0] as unknown as [any])[0]).toMatchObject({
      type: 'app.settings.set',
      input: { auto_archive_merged: false },
      expected_revision: null,
    });
    expect(Object.keys((bridge.command.mock.calls[0] as unknown as [any])[0].input)).toEqual([
      'auto_archive_merged',
    ]);
    expect(toggle(h.value).props.checked).toBe(false);
    expect(alerts(h.value)).toEqual([]);
  });
});

describe('session recap switch', () => {
  const LABEL = zh('settings.general.sessionRecap');
  function app(recap: boolean | undefined) {
    const bridge = {
      ...desk(),
      query: vi.fn(async (method: string) =>
        method === 'app.settings'
          ? {
              ok: true as const,
              value: { auto_git_init: true, auto_archive_merged: false, session_recap: recap },
            }
          : { ok: false as const, error: { code: 'unknown_route', message: method } },
      ),
      command: vi.fn(async () => ({ ok: true, value: {} })),
    };
    vi.stubGlobal('window', { pantheon: bridge });
    return bridge;
  }
  async function recapRow() {
    const page = mount(() => GeneralPage());
    const shown = named(page.value, 'SessionRecapRow');
    const h = mount(() => (shown.type as (props: unknown) => ReactNode)(shown.props));
    await h.flush();
    return h;
  }
  const recap = (tree: unknown) =>
    find(tree as never, (n) => n.type === 'input' && n.props['aria-label'] === LABEL);

  it('shows the stored value and writes only session_recap', async () => {
    const bridge = app(true);
    const h = await recapRow();
    expect(rowLabels(h.value)).toEqual([LABEL]);
    expect(row(h.value, 'general.sessionRecap')).toBeDefined();
    expect(recap(h.value).props.checked).toBe(true);
    recap(h.value).props.onChange({ target: { checked: false } });
    await h.flush();
    expect(bridge.command.mock.calls.map((c) => (c as unknown as [any])[0].input)).toEqual([
      { session_recap: false },
    ]);
    expect(recap(h.value).props.checked).toBe(false);
  });

  it('reads an absent value as on', async () => {
    app(undefined);
    const h = await recapRow();
    expect(recap(h.value).props.checked).toBe(true);
  });
});
