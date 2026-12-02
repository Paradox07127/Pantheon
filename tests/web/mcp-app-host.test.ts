import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { App } from '../../apps/web/node_modules/@modelcontextprotocol/ext-apps/dist/src/app.js';
import { InMemoryTransport } from '../../apps/web/node_modules/@modelcontextprotocol/client/dist/index.mjs';
import { createAppHost, loadAppHost, type AppHostDeps } from '@/components/mcp-app/host';

type DisplayMode = 'inline' | 'fullscreen' | 'pip';
type Received = { method: string; params: unknown };

// Each view set up, closed after its test.
let apps: App[] = [];

function setup(
  views: {
    modes?: DisplayMode[];
    deps?: Partial<AppHostDeps>;
    permissions?: Parameters<typeof createAppHost>[0]['permissions'];
  } = {},
) {
  const deps = {
    sendMessage: vi.fn(async (_text: string) => {}),
    setModelContext: vi.fn(async (_text: string) => {}),
    userGesture: vi.fn(() => true),
    openLink: vi.fn(async (_url: string) => true),
    setDisplayMode: vi.fn((mode: DisplayMode) => mode),
    onSize: vi.fn(),
    log: vi.fn(),
    ...views.deps,
  };
  const host = createAppHost({
    toolCallId: 'call-weather',
    toolName: 'show_weather',
    server: 'weather',
    hostContext: {
      theme: 'light',
      displayMode: 'inline',
      availableDisplayModes: ['inline', 'fullscreen'],
      containerDimensions: { maxHeight: 600, width: 640 },
      locale: 'en-US',
      timeZone: 'Europe/London',
      platform: 'desktop',
      styles: { variables: { '--color-background-primary': '#fff' } },
    },
    csp: { connectDomains: ['https://api.example.com'] },
    permissions: views.permissions,
    deps,
  });
  const app = new App(
    { name: 'weather-view', version: '1.0.0' },
    views.modes ? { availableDisplayModes: views.modes } : {},
    { autoResize: false },
  );
  const received: Received[] = [];
  app.addEventListener('toolinput', (params) => received.push({ method: 'tool-input', params }));
  app.addEventListener('toolresult', (params) => received.push({ method: 'tool-result', params }));
  app.addEventListener('toolcancelled', (params) =>
    received.push({ method: 'tool-cancelled', params }),
  );
  const [hostSide, viewSide] = InMemoryTransport.createLinkedPair();
  const start = async () => {
    await host.connect(hostSide);
    await app.connect(viewSide);
  };
  apps.push(app);
  return { host, app, deps, received, start };
}

beforeAll(async () => {
  await loadAppHost();
});

afterEach(async () => {
  await Promise.all(apps.map((app) => app.close()));
  apps = [];
});

describe('MCP App host bridge', () => {
  it('answers the handshake with the host context and no server tools', async () => {
    const { app, start } = setup();
    await start();
    const context = app.getHostContext();
    expect(context?.theme).toBe('light');
    expect(context?.displayMode).toBe('inline');
    expect(context?.availableDisplayModes).toEqual(['inline', 'fullscreen']);
    expect(context?.platform).toBe('desktop');
    expect(context?.styles?.variables).toEqual({ '--color-background-primary': '#fff' });
    expect(context?.toolInfo).toMatchObject({ id: 'call-weather', tool: { name: 'show_weather' } });
    const capabilities = app.getHostCapabilities();
    expect(capabilities?.serverTools).toBeUndefined();
    expect(capabilities?.serverResources).toBeUndefined();
    expect(capabilities?.openLinks).toEqual({});
    expect(capabilities?.sandbox?.csp).toEqual({ connectDomains: ['https://api.example.com'] });
  });

  it('refuses tool calls from the view and forwards nothing', async () => {
    const { app, deps, start } = setup();
    await start();
    await expect(app.callServerTool({ name: 'show_weather', arguments: {} })).rejects.toThrow(
      /tool/i,
    );
    for (const dep of Object.values(deps)) expect(dep).not.toHaveBeenCalled();
  });

  it('refuses a link the user did not click or type for in the frame', async () => {
    const { app, deps, start } = setup({ deps: { userGesture: vi.fn(() => false) } });
    await start();
    await expect(app.openLink({ url: 'https://example.com/' })).rejects.toMatchObject({
      code: -32000,
    });
    expect(deps.openLink).not.toHaveBeenCalled();
  });
});
