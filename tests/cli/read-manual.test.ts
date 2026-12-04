import { afterEach, expect, it, vi } from 'vitest';
import { Client } from '../../apps/cli/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../apps/cli/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { createMcpServer } from '../../apps/cli/dist/mcp.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.reverse().splice(0)) await close();
  vi.unstubAllGlobals();
});

async function connect() {
  const routes: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    routes.push(new URL(input instanceof Request ? input.url : input).pathname);
    return Response.json({
      principal: {
        id: 'session:reviewer',
        role: 'reviewer',
        session_id: 'reviewer',
        project_id: 'project',
        expires_at: Date.now() + 60_000,
      },
    });
  });
  const server = await createMcpServer('http://127.0.0.1:4321', 'session-token');
  const client = new Client({ name: 'manual-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  cleanup.push(async () => {
    await client.close();
    await server.close();
  });
  const read = async (section?: string) => {
    const result = await client.callTool({
      name: 'read_manual',
      arguments: section === undefined ? {} : { section },
    });
    expect(result.isError).not.toBe(true);
    return (result.content as { text: string }[])[0]!.text;
  };
  return { client, read, routes };
}

it('lists the manual sections when no section is given', async () => {
  const { client, read, routes } = await connect();
  expect((await client.listTools()).tools.map((tool) => tool.name)).toContain('read_manual');
  const text = await read();
  expect(text).toContain('# Pantheon agent manual');
  expect(text).toContain('## 5. Drawing');
  expect(text).toContain('## 10. Rules');
  expect(text).not.toContain('`kind`');
  expect(routes).not.toContain('/v1/commands');
});

it.each(['5', 'drawing', 'DRAWING'])('returns one section for %s', async (section) => {
  const { read } = await connect();
  const text = await read(section);
  expect(text.startsWith('## 5. Drawing')).toBe(true);
  expect(text).toContain('`replaces`');
  expect(text).not.toContain('## 6.');
});

it('lists the sections and says so when no section matches', async () => {
  const { read } = await connect();
  const text = await read('nonexistent heading');
  expect(text).toContain('nonexistent heading');
  expect(text).toContain('## 1. What Pantheon is');
  expect(text).toContain('## 10. Rules');
});
