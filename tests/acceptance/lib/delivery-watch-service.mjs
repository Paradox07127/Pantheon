// A separately restartable fixture daemon. Only the offered local adapters are installed.
import { appendFileSync } from 'node:fs';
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
const { startDaemon } = await load('daemon');
const { FixtureAdapter } = await load('adapters');
const reviewer = new FixtureAdapter();
const reviewerSend = reviewer.send.bind(reviewer);
reviewer.send = async (handle, turn) => {
  const unknown = turn.input.includes('WATCH_RECEIPT_LOST');
  const event = {
    session_id: handle.platform_session_id,
    turn_id: turn.turn_id,
    at: Date.now(),
    tag: unknown ? 'WATCH_RECEIPT_LOST' : turn.input.includes('WATCH_EXACT') ? 'WATCH_EXACT' : null,
    unknown,
  };
  appendFileSync(path.join(workspace, 'reviewer-sends.jsonl'), JSON.stringify(event) + '\n', {
    mode: 0o600,
  });
  if (unknown) throw new Error('Fixture interrupted after admission; native receipt unavailable.');
  return reviewerSend(handle, turn);
};
const meter = new FixtureAdapter(40, false, true);
meter.name = 'fixture-meter';
const writer = deliveryHandoffWriter(FixtureAdapter, workspace, ['accept']);
const home = path.join(workspace, 'home'),
  data = path.join(workspace, 'state');
const da = await startDaemon({
  directory: data,
  adapters: [reviewer, writer, meter],
  intervalMs: 150,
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
});
process.send({ url: da.url, token: da.token });
process.on('message', async (msg) => {
  if (msg === 'stop') {
    await da.close();
    process.exit(0);
  }
});
