import { afterEach, expect, it, vi } from 'vitest';
import { Client } from '../../apps/cli/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../apps/cli/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import type { Session } from '@pantheon/domain';
import { botTools, coordinationTools, mainAgentTools, sessionTools } from '@pantheon/protocol';
import { createMcpServer } from '../../apps/cli/src/mcp.js';
import { baselineSkill } from '../../packages/control/src/baseline-skill.js';
import { purposeSessionInstructions } from '../../packages/control/src/context.js';
import {
  MEMORY_INSTRUCTIONS,
  MEMORY_READ_INSTRUCTIONS,
} from '../../packages/control/src/memory.js';
import { projectSetupSkill } from '../../packages/control/src/project-setup-skill.js';
import {
  CONDUCTOR_INSTRUCTIONS,
  MAIN_AGENT_TOOL_INSTRUCTIONS,
} from '../../packages/control/src/conductor.js';

const known = new Set([
  ...Object.values(sessionTools).flatMap((tools) => Object.keys(tools)),
  ...Object.keys(coordinationTools),
  ...Object.keys(botTools),
  ...Object.values(mainAgentTools).flatMap((tools) => Object.keys(tools)),
  'read_manual',
]);

// A snake_case or dotted name, alone or in a list, right after call, use, "tools are" or "tools and".
const NAME = String.raw`[a-z][a-z0-9]*(?:[_.][a-z0-9]+)+`;
const LIST = new RegExp(
  String.raw`\b(?:call|use|tools? (?:are|and))\s+(${NAME}(?:(?:,\s*|\s+and\s+|\s+or\s+)${NAME})*)`,
  'gi',
);

const toolNames = (text: string) =>
  [...text.matchAll(LIST)].flatMap((match) => match[1]!.split(/,\s*|\s+and\s+|\s+or\s+/));

const purpose = (tag: Partial<Session>) => purposeSessionInstructions(tag as Session)!;

const injected: Record<string, string> = {
  conductor: CONDUCTOR_INSTRUCTIONS,
  'conductor memory': MAIN_AGENT_TOOL_INSTRUCTIONS.memory,
  'conductor drawing': MAIN_AGENT_TOOL_INSTRUCTIONS.draw,
  baseline: baselineSkill,
  intro: purpose({ intro: {} as Session['intro'] }),
  'change story': purpose({ change_story: {} as Session['change_story'] }),
  reviewer: purpose({ review_id: 'review-1' }),
  memory: MEMORY_INSTRUCTIONS,
  'memory without writing': MEMORY_READ_INSTRUCTIONS,
  'project setup': projectSetupSkill,
};

it.each(Object.entries(injected))(
  'names only tools the model is given in the %s instructions',
  (_, text) => {
    for (const name of toolNames(text)) expect(known, name).toContain(name);
  },
);

afterEach(() => vi.unstubAllGlobals());

it('describes each bot tool naming only tools the model is given', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      principal: {
        id: 'session:bot',
        role: 'conductor',
        session_id: 'bot',
        project_id: 'project',
        expires_at: Date.now() + 60_000,
      },
      main_agent_tools: [],
      allowed_tool_names: [...Object.values(sessionTools.conductor), ...Object.values(botTools)],
    }),
  );
  const server = await createMcpServer('http://127.0.0.1:4321', 'session-token');
  const client = new Client({ name: 'injected-tool-names-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const listed = new Map(
      (await client.listTools()).tools.map((tool) => [tool.name, tool.description]),
    );
    for (const name of [
      'read_delivery',
      'session_read',
      'create_delivery',
      'update_contract',
      'accept_contract',
      'offer_handoff',
      'recall_handoff',
      'watch_delivery',
      'unwatch_delivery',
      'queue_review',
      'cancel_review',
      'land_delivery',
      'assign_delivery',
      'tell_user',
      'follow_up',
      'follow_up_cancel',
      'answer_request',
    ]) {
      const description = listed.get(name);
      expect(description, name).toBeTruthy();
      for (const named of toolNames(description!))
        expect(known, `${name}: ${named}`).toContain(named);
    }
  } finally {
    await client.close();
    await server.close();
  }
});
