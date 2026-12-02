// Dedicated child: all runtime adapters are local fixtures, with separate journals for the writer and coordinator.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { deliveryHandoffWriter } from './delivery-handoff-writer.mjs';
const [workspace, resources] = process.argv.slice(2);
const load = (name) =>
  import(
    resources
      ? pathToFileURL(
          path.join(
            resources,
            'daemon',
            name === 'daemon'
              ? 'dist/index.js'
              : 'node_modules/@pantheon/' + name + '/dist/index.js',
          ),
        )
      : '@pantheon/' + name
  );
const { startDaemon } = await load('daemon'),
  { FixtureAdapter } = await load('adapters');
const journal = path.join(workspace, 'coordinator-send.jsonl'),
  killSwitch = path.join(workspace, 'test-crash-point');
const sha = (t) => createHash('sha256').update(t).digest('hex');
const writer = deliveryHandoffWriter(FixtureAdapter, workspace, ['accept']);
class Coordinator extends FixtureAdapter {
  constructor() {
    super();
    this.name = 'fixture-coordinator';
    this.scopes = new WeakMap();
  }
  async resume(spec, id, emit) {
    const h = await super.resume(spec, id, emit);
    this.scopes.set(h, {
      role: spec.role,
      analysis: spec.runtime_analysis === true,
      isolated_empty_workspace:
        spec.workspace?.path ===
          path.join(workspace, 'managed', 'delivery-coordinator', spec.platform_session_id) &&
        spec.cwd === spec.workspace.path &&
        readdirSync(spec.cwd).length === 0,
      platform_tools: !!spec.pantheon_mcp,
      extensions: spec.extensions?.mode ?? null,
      project_id: spec.project_id,
      root_count: spec.sandbox?.writable_roots?.length ?? null,
      tools: spec.mcp_servers?.flatMap((s) => [s.name]) ?? [],
      skills: spec.skills?.length ?? null,
    });
    return h;
  }
  async send(h, turn) {
    const challenge = /^ACK[ \t]+([0-9a-f-]{36})[ \t]*$/im.exec(turn.input)?.[1];
    const ids = [
      ...new Set(turn.input.match(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi) ?? []),
    ].filter((id) => id !== challenge);
    const scope = this.scopes.get(h);
    appendFileSync(
      journal,
      JSON.stringify({
        turn_id: turn.turn_id,
        session_id: h.platform_session_id,
        ...scope,
        read_only: turn.read_only === true,
        confirmation_only: turn.confirmation_only === true,
        prompt_bytes: Buffer.byteLength(turn.input),
        prompt_sha256: sha(turn.input),
        challenge_sha256: challenge ? sha(challenge) : null,
        ids,
        decision_ids: [...turn.input.matchAll(/"decision_id"\s*:\s*"([^"]+)"/g)].map((m) => m[1]),
        batch_hashes: [...turn.input.matchAll(/[a-f0-9]{64}/g)].map((m) => m[0]),
        contains_private: turn.input.includes('PRIVATE-END-TO-END'),
        at: Date.now(),
      }) + '\n',
      { mode: 0o600 },
    );
    if (!challenge || !turn.read_only || !turn.confirmation_only)
      throw Error('Fixture coordinator did not receive a bounded confirmation-only request.');
    return super.send(h, {
      ...turn,
      input: 'fixture-script\n' + JSON.stringify([{ wait: 100 }, { say: 'ACK ' + challenge }]),
    });
  }
}
const home = path.join(workspace, 'home'),
  data = path.join(workspace, 'state');
const da = await startDaemon({
  directory: data,
  adapters: [new FixtureAdapter(), writer, new Coordinator()],
  intervalMs: 160,
  mcpEntry: resources
    ? path.join(resources, 'cli/dist/index.js')
    : path.resolve('apps/cli/dist/index.js'),
  workspaceRoot: path.join(workspace, 'managed'),
  userConfigDir: path.join(workspace, 'config'),
  protectionPaths: {
    dataDir: data,
    backupDir: path.join(workspace, 'backup'),
    desktopUserDataDir: path.join(data, 'desktop'),
    home,
    codexHome: path.join(home, '.codex'),
  },
  failpoint: (name) => {
    if (existsSync(killSwitch) && readFileSync(killSwitch, 'utf8').trim() === name)
      process.kill(process.pid, 'SIGKILL');
  },
});
process.send({ url: da.url, token: da.token });
process.on('message', async (msg) => {
  if (msg === 'stop') {
    await da.close();
    process.exit(0);
  }
  if (msg === 'trim') {
    const cursor = da.store.cursor();
    da.store.pruneEvents(cursor + 1);
    process.send({
      trimmed: cursor,
      remaining_old: da.store
        .statement('SELECT count(*) AS n FROM events WHERE sequence<=?')
        .get(cursor).n,
    });
  }
});
