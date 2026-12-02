// Every accepted native call passes unmodified through to the actual fixture reviewer.
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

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
  { FixtureAdapter } = await load('adapters'),
  { hash } = await load('domain');
class RecordingReviewer extends FixtureAdapter {
  scopes = new WeakMap();
  constructor() {
    super(40, false, true);
  }
  async resume(spec, nativeId, emit) {
    const handle = await super.resume(spec, nativeId, (e) =>
      emit(
        e.kind === 'session.started'
          ? { ...e, requested_model: spec.model, reported_model: 'fixture' }
          : e,
      ),
    );
    this.scopes.set(handle, {
      role: spec.role,
      writable_roots: spec.sandbox.writable_roots.length,
    });
    handle.reported_model = 'fixture';
    return handle;
  }
  async send(handle, turn) {
    const input = turn.input;
    const marker = 'Prior review evidence.';
    const at = input.indexOf(marker);
    const entry = {
      session_id: handle.platform_session_id,
      turn_id: turn.turn_id,
      read_only:
        this.scopes.get(handle)?.role === 'reviewer' &&
        this.scopes.get(handle)?.writable_roots === 0,
      turn_read_only: turn.read_only === true,
      model: handle.reported_model ?? null,
      raw_sha256: createHash('sha256').update(input).digest('hex'),
      canonical_sha256: hash(input),
      bytes: Buffer.byteLength(input),
      has_prior: at >= 0,
      previous_id:
        at >= 0 ? (/"review_id":"([\w-]+)"/.exec(input.slice(at, at + 4000))?.[1] ?? null) : null,
    };
    appendFileSync(path.join(workspace, 'reviewer-inputs.jsonl'), JSON.stringify(entry) + '\n', {
      mode: 0o600,
    });
    return super.send(handle, turn);
  }
}
const reviewer = new RecordingReviewer(),
  writer = new FixtureAdapter();
writer.name = 'fixture-writer';
const home = path.join(workspace, 'home'),
  data = path.join(workspace, 'state');
const da = await startDaemon({
  directory: data,
  adapters: [reviewer, writer],
  intervalMs: 160,
  mcpEntry: resources
    ? path.join(resources, 'cli/dist/index.js')
    : path.resolve('apps/cli/dist/index.js'),
  workspaceRoot: path.join(workspace, 'managed'),
  userConfigDir: path.join(workspace, 'config'),
  protectionPaths: {
    dataDir: data,
    backupDir: path.join(workspace, 'backups'),
    desktopUserDataDir: path.join(data, 'desktop'),
    home,
    codexHome: path.join(home, '.codex'),
  },
});
process.send({ url: da.url, token: da.token });
process.on('message', async (m) => {
  if (m === 'stop') {
    await da.close();
    process.exit(0);
  }
});
