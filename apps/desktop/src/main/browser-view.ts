import { randomUUID } from 'node:crypto';
import { session, WebContentsView, type BrowserWindow } from 'electron';
import { BROWSER_TEXT_LIMIT, type BridgeResult, type BrowserBounds } from '@pantheon/protocol';
import type { createIpc } from './ipc.js';

const browsers = new Map<BrowserWindow, { id: string; view: WebContentsView }>();
export const invalidBrowserInput: BridgeResult<never> = {
  ok: false,
  error: { code: 'invalid_input', message: 'Invalid browser request' },
};
const browserUrl = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
};
const browserBounds = (value: unknown): value is BrowserBounds => {
  if (typeof value !== 'object' || value === null) return false;
  const bounds = value as BrowserBounds;
  return (
    [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isInteger) &&
    bounds.width >= 0 &&
    bounds.height >= 0
  );
};
export const closeBrowser = (window: BrowserWindow): void => {
  const browser = browsers.get(window);
  if (!browser) return;
  browsers.delete(window);
  window.contentView.removeChildView(browser.view);
  browser.view.webContents.close();
};
// A screenshot shrinks until its base64 fits well inside the daemon's 1 MiB command limit.
const CAPTURE_BASE64_MAX = 700_000;
export const forgetBrowser = (window: BrowserWindow): void => {
  const browser = browsers.get(window);
  browsers.delete(window);
  browser?.view.webContents.close();
};
export const handleBrowser = (
  handleFrom: ReturnType<typeof createIpc>['handleFrom'],
  openWebLink: (link: string) => Promise<BridgeResult<null>>,
): void => {
  for (const action of [
    'Open',
    'Navigate',
    'Back',
    'Forward',
    'Reload',
    'SetBounds',
    'Close',
    'Read',
    'Capture',
  ]) {
    handleFrom(`pantheon:browser${action}`, async (from, input: unknown) => {
      if (typeof input !== 'object' || input === null) return invalidBrowserInput;
      const request = input as { id?: unknown; url?: unknown; bounds?: unknown };
      const url = action === 'Open' || action === 'Navigate' ? browserUrl(request.url) : null;
      if ((action === 'Open' || action === 'Navigate') && url === null) return invalidBrowserInput;
      if ((action === 'Open' || action === 'SetBounds') && !browserBounds(request.bounds))
        return invalidBrowserInput;
      let browser = browsers.get(from);
      if (action !== 'Open' && (typeof request.id !== 'string' || browser?.id !== request.id))
        return invalidBrowserInput;
      if (action === 'Open' && !browser) {
        // Electron grants any permission a session has no handler for.
        const browserSession = session.fromPartition('persist:pantheon-browser');
        browserSession.setPermissionRequestHandler((_contents, _permission, answer) =>
          answer(false),
        );
        browserSession.setPermissionCheckHandler(() => false);
        const view = new WebContentsView({
          webPreferences: {
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            partition: 'persist:pantheon-browser',
          },
        });
        browser = { id: randomUUID(), view };
        browsers.set(from, browser);
        from.contentView.addChildView(view);
        const contents = view.webContents;
        const id = browser.id;
        const sendState = (): void => {
          if (browsers.get(from)?.id !== id || from.webContents.isDestroyed()) return;
          from.webContents.send('pantheon:browser-state', {
            id,
            url: contents.getURL(),
            title: contents.getTitle(),
            can_go_back: contents.navigationHistory.canGoBack(),
            can_go_forward: contents.navigationHistory.canGoForward(),
            loading: contents.isLoading(),
          });
        };
        contents
          .on('did-start-loading', sendState)
          .on('did-stop-loading', sendState)
          .on('did-navigate', sendState)
          .on('did-navigate-in-page', sendState)
          .on('page-title-updated', sendState);
        // Navigation and redirects are separate network entry points from renderer IPC.
        const stayOnWeb = (event: { url: string; preventDefault: () => void }): void => {
          if (browserUrl(event.url) === null) event.preventDefault();
        };
        contents
          .on('will-navigate', stayOnWeb)
          .on('will-redirect', stayOnWeb)
          .on('will-frame-navigate', stayOnWeb);
        contents.setWindowOpenHandler(({ url }) => {
          const link = browserUrl(url);
          if (link !== null) void openWebLink(link);
          return { action: 'deny' };
        });
      }
      const { id, view } = browser!;
      const contents = view.webContents;
      if (action === 'Open' || action === 'SetBounds') {
        // The page measures in CSS pixels, which its zoom scales.
        const zoom = from.webContents.getZoomFactor();
        const { x, y, width, height } = request.bounds as BrowserBounds;
        view.setBounds({
          x: Math.round(x * zoom),
          y: Math.round(y * zoom),
          width: Math.round(width * zoom),
          height: Math.round(height * zoom),
        });
      }
      if (action === 'Open' || action === 'Navigate') {
        try {
          await contents.loadURL(url!);
        } catch (error) {
          return { ok: false, error: { code: 'browser_load_failed', message: String(error) } };
        }
      } else if (action === 'Back' && contents.navigationHistory.canGoBack())
        contents.navigationHistory.goBack();
      else if (action === 'Forward' && contents.navigationHistory.canGoForward())
        contents.navigationHistory.goForward();
      else if (action === 'Reload') contents.reload();
      else if (action === 'Close') closeBrowser(from);
      else if (action === 'Read') {
        const text = String(
          await contents.executeJavaScript('document.body ? document.body.innerText : ""'),
        );
        return {
          ok: true,
          value: {
            url: contents.getURL(),
            title: contents.getTitle(),
            text: text.slice(0, BROWSER_TEXT_LIMIT),
            truncated: text.length > BROWSER_TEXT_LIMIT,
          },
        };
      } else if (action === 'Capture') {
        const image = await contents.capturePage();
        if (image.isEmpty())
          return {
            ok: false,
            error: { code: 'browser_capture_failed', message: 'The page has not painted anything' },
          };
        let width = Math.min(image.getSize().width, 1280),
          png = image.resize({ width }).toPNG().toString('base64');
        while (png.length > CAPTURE_BASE64_MAX && width > 320) {
          width = Math.round(width * 0.75);
          png = image.resize({ width }).toPNG().toString('base64');
        }
        if (png.length > CAPTURE_BASE64_MAX)
          return {
            ok: false,
            error: {
              code: 'browser_capture_failed',
              message: 'The screenshot is too large even at its narrowest width',
            },
          };
        return { ok: true, value: { url: contents.getURL(), title: contents.getTitle(), png } };
      }
      return { ok: true, value: action === 'Open' ? { id } : null };
    });
  }
};
