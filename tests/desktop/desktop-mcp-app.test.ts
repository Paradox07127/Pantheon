import { expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { appCsp, AppPages } from '../../apps/desktop/src/main/mcp-app.js';

const DEFAULT_CSP =
  "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; connect-src 'none'; object-src 'none'";

it('drops domain entries that could break out of a directive or are not https or wss', () => {
  const policy = appCsp({
    resourceDomains: [
      "https://a.example.com; script-src 'unsafe-eval'",
      'https://b.example.com,https://c.example.com',
      "https://'unsafe-eval'",
      'https://d.example.com https://e.example.com',
      'https://f.example.com\nscript-src *',
      'http://g.example.com',
      'javascript:alert(1)',
      'h.example.com',
      'https://*.example.com',
    ],
    connectDomains: ['"https://i.example.com"', 'wss://j.example.com'],
  });
  expect(policy).toContain("script-src 'self' 'unsafe-inline' https://*.example.com;");
  expect(policy).toContain('connect-src wss://j.example.com;');
  for (const dropped of ['unsafe-eval', 'b.example', 'c.example', 'd.example', 'f.example'])
    expect(policy).not.toContain(dropped);
  for (const dropped of ['g.example', 'javascript', 'h.example', 'i.example'])
    expect(policy).not.toContain(dropped);
});

it('serves each app page on its own origin with its policy header and evicts and releases pages', async () => {
  const pages = new AppPages();
  const owner = new EventEmitter() as BrowserWindow;
  const other = new EventEmitter() as BrowserWindow;
  const html = '<h1>App</h1>';
  const first = pages.serve(owner, { html, csp: { connectDomains: ['https://api.example.com'] } });
  const second = pages.serve(owner, { html: 'second' });
  expect(first.startsWith('pantheon-app://')).toBe(true);
  expect(new URL(first).host).not.toBe(new URL(second).host);
  expect(pages.owns(owner, first)).toBe(true);
  expect(pages.owns(other, first)).toBe(false);
  const response = await pages.respond({ url: first });
  expect(await response.text()).toBe(html);
  expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
  expect(response.headers.get('Content-Security-Policy')).toBe(
    appCsp({ connectDomains: ['https://api.example.com'] }),
  );
  expect((await pages.respond({ url: second })).headers.get('Content-Security-Policy')).toBe(
    DEFAULT_CSP,
  );
  for (const suffix of ['libraries/charts.js', 'index.html', 'other'])
    expect((await pages.respond({ url: first + suffix })).status).toBe(404);
  for (let index = 0; index < 199; index++) pages.serve(owner, { html: String(index) });
  expect((await pages.respond({ url: first })).status).toBe(404);
  expect((await pages.respond({ url: second })).status).toBe(200);
  pages.release(other, second);
  expect((await pages.respond({ url: second })).status).toBe(200);
  pages.release(owner, second);
  expect((await pages.respond({ url: second })).status).toBe(404);
  expect(pages.owns(owner, second)).toBe(false);
  const third = pages.serve(owner, { html: 'third' });
  owner.emit('closed');
  expect((await pages.respond({ url: third })).status).toBe(404);
});
