import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount as host, text, unmountAll } from './web-hook-host.js';
vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
import { ContextBreakdown } from '@/screens/sessions/ContextBreakdown';

const breakdown = {
  categories: [
    { id: 'system_prompt', tokens: 3_000, kind: 'used' },
    { id: 'system_tools', tokens: 14_000, kind: 'used' },
    { id: 'mcp_tools', tokens: 9_000, kind: 'used' },
    { id: 'custom_agents', tokens: 1_000, kind: 'used' },
    { id: 'memory_files', tokens: 4_000, kind: 'used' },
    { id: 'skills', tokens: 2_000, kind: 'used' },
    { id: 'messages', tokens: 150_000, kind: 'used' },
    { id: 'autocompact_buffer', tokens: 33_000, kind: 'buffer' },
    { id: 'free_space', tokens: 184_000, kind: 'free' },
    { id: 'mcp_tools_deferred', tokens: 41_000, kind: 'deferred' },
  ],
  memory_files: [
    { path: 'CLAUDE.md', tokens: 3_000 },
    { path: 'MEMORY.md', tokens: 1_000 },
  ],
  mcp_tools: [{ name: 'search', server: 'docs', tokens: 9_000, loaded: true }],
  agents: [],
};
const claude = {
  input_tokens: 1_200_000,
  output_tokens: 38_000,
  context_tokens: 183_000,
  context_window: 400_000,
  context_breakdown: breakdown,
};

afterEach(unmountAll);
const mount = (usage: unknown) => host(() => ContextBreakdown({ usage }));

describe('context breakdown', () => {
  it('heads the breakdown with the share of the window used and the tokens used of it', () => {
    const h = mount(claude);
    expect(text(h.value)).toContain('已用 45.8%');
    expect(text(h.value)).toContain('183k / 400k');
  });
});
