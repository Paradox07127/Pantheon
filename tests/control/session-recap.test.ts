import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session, SessionTurn } from '@pantheon/domain';
import { agentEvent } from '../../packages/control/dist/agent.js';
import type { ControlContext } from '../../packages/control/dist/context.js';
import { awaitWorkspaceReady, eventually, fixture } from '../helpers.js';
import { git } from './workbench-fixture.js';

type Reply = {
  text: string;
  usage?: { input_tokens: number; output_tokens: number };
  model?: string;
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function setup(turnSummarizer: (prompt: string, signal: AbortSignal) => Promise<Reply>) {
  const userConfigDir = mkdtempSync(path.join(os.tmpdir(), 'pantheon-recap-config-'));
  const f = await fixture({
    managedWorkspaces: true,
    controlOptions: { turnSummarizer, userConfigDir },
  });
  cleanups.push(async () => {
    await f.close();
    rmSync(userConfigDir, { recursive: true, force: true });
  });
  git(f.projectRoot, 'init', '--quiet', '--initial-branch=main');
  writeFileSync(path.join(f.projectRoot, 'README.md'), 'fixture\n');
  git(f.projectRoot, 'add', '.');
  git(f.projectRoot, 'commit', '--quiet', '-m', 'Initial files');
  return f;
}
type Fixture = Awaited<ReturnType<typeof setup>>;

async function completeTurn(f: Fixture, input: string) {
  const session = await f.call<Session>('session.create', {
    project_id: f.project.id,
    runtime: f.adapter.name,
    input,
  });
  await awaitWorkspaceReady(f.control, session.workspace_id!);
  await eventually(
    () => f.store.list<SessionTurn>('session_turns')[0]?.state === 'completed',
    () => f.control.tick(),
  );
  return { session, turn: f.store.list<SessionTurn>('session_turns')[0]! };
}

const recaps = (f: Fixture) =>
  f.store.events(0, undefined, 10_000).filter((event) => event.kind === 'agent.session.recapped');
const ctxOf = (f: Fixture) => (f.control as unknown as { ctx: ControlContext }).ctx;
const json = (headline: string, happened = 'Fixed the redirect', needs_you = '') =>
  JSON.stringify({ headline, needs_you, happened });

let injected = 0;
/** Records an adapter event on the session's turn, as the runtime would have sent it. */
function inject(f: Fixture, sessionId: string, turnId: string, event: Record<string, unknown>) {
  agentEvent(ctxOf(f), sessionId, {
    key: `injected-${++injected}`,
    turn_id: turnId,
    ...event,
  } as unknown as AgentEvent);
}

describe('session recaps', () => {
  it.each([
    [
      'a completed turn',
      { kind: 'turn.completed', status: 'completed' },
      'The turn ended: completed',
      undefined,
    ],
    [
      'a failed turn',
      { kind: 'turn.completed', status: 'failed', error: 'tests failed' },
      'The turn ended: failed (tests failed)',
      undefined,
    ],
    [
      'an interrupted turn',
      { kind: 'turn.completed', status: 'interrupted' },
      'The turn ended: interrupted',
      undefined,
    ],
    [
      'a permission request',
      {
        kind: 'permission.requested',
        request_id: 'request-remove-build',
        tool: 'Bash',
        detail: { input: { command: 'rm -rf build' } },
      },
      'The session waits for the user to approve the tool Bash: rm -rf build',
      'Approve rm -rf build',
    ],
  ])('recaps the session after %s and keeps the recap on it', async (_name, event, fact, needs) => {
    const replies: Reply[] = [
      { text: json('First recap') },
      {
        text: `\`\`\`json\n${json('Second recap', 'Ran the build', needs)}\n\`\`\``,
        usage: { input_tokens: 120, output_tokens: 30 },
        model: 'recap-model',
      },
    ];
    const summarizer = vi.fn(async (_prompt: string, _signal: AbortSignal) => replies.shift()!);
    const f = await setup(summarizer);
    const input = `Fix the login redirect${'.'.repeat(3000)}`;
    const { session, turn } = await completeTurn(f, input);
    await eventually(() => recaps(f).length === 1);
    const before = f.store.must<Session>('sessions', session.id).revision;
    inject(f, session.id, turn.id, event);
    await eventually(() => recaps(f).length === 2);
    const prompt = summarizer.mock.calls[1]![0];
    expect(prompt).toContain(fact);
    expect(prompt).toContain(input.slice(0, 2000));
    expect(prompt).not.toContain(input.slice(0, 2001));
    expect(prompt).toContain('fixture completed');
    const recap = {
      headline: 'Second recap',
      happened: 'Ran the build',
      ...(needs ? { needs_you: needs } : {}),
      turn_id: turn.id,
      at: expect.any(Number),
      model: 'recap-model',
    };
    expect(recaps(f)[1]).toMatchObject({
      aggregate_id: session.id,
      payload: { ...recap, usage: { input_tokens: 120, output_tokens: 30 } },
    });
    const recapped = f.store.must<Session>('sessions', session.id);
    expect(recapped.recap).toEqual(recap);
    expect(recapped.revision).toBeGreaterThan(before);
    expect(f.store.events(0, undefined, 10_000).map((e) => e.kind)).not.toContain(
      'agent.turn.summarized',
    );
  });
});
