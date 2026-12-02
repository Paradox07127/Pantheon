import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const mock = vi.hoisted(() => ({
  lock: null as any,
  server: null as any,
  fetch: null as any,
  listenError: false,
}));
vi.mock('node:net', async (actual) => {
  const value = await actual<any>();
  return { ...value, default: { ...value.default, createServer: () => mock.lock } };
});
vi.mock('node:fs', async (actual) => {
  const value = await actual<any>();
  return {
    ...value,
    chmodSync: (file: string, mode: number) => {
      if (!file.endsWith('.sock')) value.chmodSync(file, mode);
    },
  };
});
vi.mock('../../apps/daemon/node_modules/@hono/node-server/dist/index.mjs', () => ({
  serve: (options: any) => {
    mock.fetch = options.fetch;
    if (mock.listenError)
      queueMicrotask(() => mock.server.emit('error', new Error('listen failed')));
    return mock.server;
  },
}));
import { startDaemon } from '../../apps/daemon/src/index.js';
import { Store } from '@pantheon/store';
import type { Project } from '@pantheon/domain';
import { command, USER_PRINCIPAL_ID } from '@pantheon/protocol';
const roots: string[] = [];
let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
const directory = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'daemon-lifecycle-'));
  roots.push(root);
  return root;
};
beforeEach(() => {
  mock.lock = Object.assign(new EventEmitter(), {
    listen: (_socket: string, ready: () => void) => {
      queueMicrotask(ready);
    },
    close: vi.fn((ready: () => void) => ready()),
  });
  mock.server = Object.assign(new EventEmitter(), {
    listening: true,
    address: () => ({ port: 1234 }),
    close: vi.fn((ready: () => void) => ready()),
  });
  mock.listenError = false;
});
afterEach(async () => {
  if (daemon) await daemon.close();
  daemon = undefined;
  vi.restoreAllMocks();
  roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true }));
});

it('closes acquired resources after the HTTP listener fails', async () => {
  const close = vi.spyOn(Store.prototype, 'close');
  mock.listenError = true;
  mock.server.listening = false;
  await expect(startDaemon({ directory: directory(), adapters: [] })).rejects.toThrow(
    'listen failed',
  );
  expect(close).toHaveBeenCalledTimes(1);
  expect(mock.server.close).toHaveBeenCalledTimes(1);
  expect(mock.lock.close).toHaveBeenCalledTimes(1);
});

it('stores an uploaded attachment up to 20 MiB and searches the project files', async () => {
  daemon = await startDaemon({ directory: directory(), adapters: [], intervalMs: 60_000 });
  const projectRoot = path.join(directory(), 'project');
  mkdirSync(projectRoot);
  writeFileSync(path.join(projectRoot, 'answer.txt'), 'base\n');
  const project = (await daemon.control.execute(
    { id: USER_PRINCIPAL_ID, role: 'user' },
    command(USER_PRINCIPAL_ID, 'project.open', { name: 'Upload project', roots: [projectRoot] }),
  )) as Project;
  const headers = { authorization: `Bearer ${daemon.token}` };
  const upload = (bytes: number, type?: string): Promise<Response> =>
    mock.fetch(
      new Request(`http://daemon/v1/attachments?project_id=${project.id}&name=big.bin`, {
        method: 'POST',
        headers: type ? { ...headers, 'content-type': type } : headers,
        body: new Uint8Array(bytes),
      }),
    );
  const stored = await upload(2 * 1024 * 1024);
  expect(stored.status).toBe(200);
  expect(await stored.json()).toEqual({
    id: expect.any(String),
    name: 'big.bin',
    mime: 'application/octet-stream',
    size: 2 * 1024 * 1024,
  });
  expect(await (await upload(16, 'image/png')).json()).toMatchObject({ mime: 'image/png' });
  const refused = await upload(20 * 1024 * 1024 + 1);
  expect(refused.status).toBe(413);
  expect(await refused.json()).toMatchObject({ error: 'attachment_too_large' });
  const found = await mock.fetch(
    new Request(`http://daemon/v1/files.search?project_id=${project.id}&q=answer`, { headers }),
  );
  expect(await found.json()).toEqual(['answer.txt']);
});
