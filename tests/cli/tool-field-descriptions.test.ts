import { afterEach, expect, it, vi } from 'vitest';
import { Client } from '../../apps/cli/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../apps/cli/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import type { sessionTools } from '@pantheon/protocol';
import { createMcpServer } from '../../apps/cli/src/mcp.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.reverse().splice(0)) await close();
  vi.unstubAllGlobals();
});

async function listTools(role: keyof typeof sessionTools) {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      principal: {
        id: `session:${role}`,
        role,
        session_id: role,
        project_id: 'project',
        expires_at: Date.now() + 60_000,
      },
      main_agent_tools: [],
    }),
  );
  const server = await createMcpServer('http://127.0.0.1:4321', 'session-token');
  const client = new Client({ name: 'field-description-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  cleanup.push(async () => {
    await client.close();
    await server.close();
  });
  return (await client.listTools()).tools;
}

it('lists the tools that read the project and manage spawned sessions to a conductor', async () => {
  const tools = Object.fromEntries((await listTools('conductor')).map((tool) => [tool.name, tool]));
  for (const name of ['project_read', 'read_needs_you', 'message_session', 'stop_session'])
    expect(tools[name]?.description, name).toBeTruthy();
  expect(tools.message_session!.description).toContain('2 messages a minute');
  expect(
    (tools.spawn_session!.inputSchema.properties as Record<string, { enum?: string[] }>)
      .permission_mode?.enum,
  ).toEqual(['ask', 'auto_edit']);
});
