import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deliveryHandoffWriter } from '../lib/delivery-handoff-writer.mjs';

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), '../../..');
const [, , phase, arg, bundle] = process.argv;
const load = (name) =>
  bundle
    ? import(
        pathToFileURL(
          path.join(
            bundle,
            'daemon',
            ...(name === 'daemon' ? [] : ['node_modules', '@pantheon', name]),
            'dist/index.js',
          ),
        ).href
      )
    : import('@pantheon/' + name);
const read = (filename) => JSON.parse(readFileSync(filename, 'utf8'));
const save = (filename, value) =>
  writeFileSync(filename, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

async function worker(workspace) {
  const home = path.join(workspace, 'home'),
    data = path.join(workspace, 'state'),
    repo = path.join(workspace, 'repo');
  Object.assign(process.env, {
    HOME: home,
    PANTHEON_DATA_DIR: data,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  });
  const [{ startDaemon }, { FixtureAdapter }, { command, USER_PRINCIPAL_ID }] = await Promise.all(
    ['daemon', 'adapters', 'protocol'].map(load),
  );
  const writer = deliveryHandoffWriter(FixtureAdapter, workspace, ['accept']);
  const historical = path.join(workspace, 'references.json');
  const count = () =>
    existsSync(path.join(workspace, 'fixture-writer-receipts.jsonl'))
      ? readFileSync(path.join(workspace, 'fixture-writer-receipts.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
          .filter((r) => r.confirmation_only).length
      : 0;
  if (phase === 'interrupt-send') {
    const send = writer.send.bind(writer);
    writer.send = async (handle, turn) => {
      if (turn.confirmation_only) {
        assert.equal(turn.read_only, true);
        save(path.join(workspace, 'entered.json'), {
          turn_id: turn.turn_id,
          session_id: handle.platform_session_id,
          received_native_ack: false,
        });
        process.kill(process.pid, 'SIGKILL');
      }
      return send(handle, turn);
    };
  }
  const da = await startDaemon({
    directory: data,
    workspaceRoot: path.join(workspace, 'managed'),
    userConfigDir: path.join(workspace, 'config'),
    protectionPaths: {
      home,
      codexHome: path.join(home, '.codex'),
      dataDir: data,
      desktopUserDataDir: path.join(home, 'desktop'),
      backupDir: path.join(workspace, 'backups'),
    },
    adapters: [new FixtureAdapter(), writer],
    intervalMs: 600000,
    ...(phase === 'lose-receipt' && {
      failpoint: (name) => {
        if (name === 'handoff_native_send_before_receipt') process.kill(process.pid, 'SIGKILL');
      },
    }),
    ...(bundle && { mcpEntry: path.join(bundle, 'cli/dist/index.js') }),
  });
  const p = { id: USER_PRINCIPAL_ID, role: 'user' };
  const call = (type, input, revision = null) =>
    da.control.execute(p, command(p.id, type, input, revision));
  const tickUntil = async (pred) => {
    for (let i = 0; i < 130; i++) {
      if (await pred()) return;
      await da.control.tick();
      await delay(40);
    }
    throw Error('Worker condition timed out in ' + phase);
  };
  try {
    if (phase === 'queue') {
      git(repo, 'init', '-q', '-b', 'main');
      git(repo, 'config', 'user.name', 'Fixture');
      git(repo, 'config', 'user.email', 'fixture@example.invalid');
      writeFileSync(path.join(repo, 'answer.txt'), '0\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'Original');
      git(repo, 'switch', '-qc', 'answer');
      const base = git(repo, 'rev-parse', 'HEAD');
      const project = await call('project.open', {
        name: 'Restart handoff fixture',
        roots: [repo],
      });
      const s = await call('session.create', {
        project_id: project.id,
        runtime: writer.name,
        workspace: 'in_place',
        input: 'fixture-script\n[{"say":"Ready."}]',
      });
      await tickUntil(() =>
        da.store
          .list('session_turns')
          .some((t) => t.session_id === s.id && t.state === 'completed'),
      );
      const delivery = await call('delivery.create', {
        project_id: project.id,
        title: 'Restart verification',
        root: repo,
        branch: 'answer',
        target_branch: 'main',
        writer: writer.name,
        reviewer: 'fixture',
        criteria: ['Keep the source intact.'],
      });
      const signed = await call(
        'delivery.contract.accept',
        { delivery_id: delivery.id, version: 1 },
        delivery.revision,
      );
      const input = {
        delivery_id: delivery.id,
        contract_version: 1,
        session_id: s.id,
        expected_head: base,
        expected_target: base,
      };
      const queued = await call('delivery.handoff.offer', input, signed.revision);
      assert.equal(queued.state, 'queued');
      assert.equal(count(), 0);
      save(historical, {
        project_id: project.id,
        delivery_id: delivery.id,
        session_id: s.id,
        base,
        first: queued.id,
        input,
      });
      process.kill(process.pid, 'SIGKILL');
      return;
    }
    const refs = read(historical);
    const row = async (id) =>
      (await da.control.deliveryRead(p, refs.delivery_id)).handoffs.find((x) => x.id === id);
    if (phase === 'resume') {
      await tickUntil(async () => (await row(refs.first)).state === 'accepted');
      const h = await row(refs.first);
      assert.equal(count(), 1);
      assert.ok(h.delivered_at && h.reply_at);
      assert.equal(h.reply, 'accepted');
      save(historical, { ...refs, accepted_turn: h.turn_id, first_native_acks: count() });
      return;
    }
    if (phase === 'interrupt-send') {
      const accepted = await row(refs.first);
      assert.equal(accepted.turn_id, refs.accepted_turn);
      await call('delivery.handoff.recall', { handoff_id: accepted.id }, accepted.revision);
      const view = await da.control.deliveryRead(p, refs.delivery_id);
      const queued = await call('delivery.handoff.offer', refs.input, view.delivery.revision);
      assert.equal(queued.state, 'queued');
      save(historical, { ...refs, second: queued.id });
      await tickUntil(() => false);
      return;
    }
    if (phase === 'lose-receipt') {
      assert.equal((await row(refs.first)).state, 'queued');
      assert.equal(count(), 0);
      await tickUntil(() => false);
      return;
    }
    for (let i = 0; i < 4; i++) await da.control.tick();
    assert.equal(git(repo, 'rev-parse', 'HEAD'), refs.base);
    assert.equal(git(repo, 'status', '--porcelain'), '');
    if (phase === 'reopen-receipt') {
      const unrecorded = await row(refs.first);
      assert.equal(unrecorded.state, 'unknown');
      assert.ok(unrecorded.sent_at);
      assert.equal(unrecorded.delivered_at, undefined);
      assert.equal(unrecorded.reply, undefined);
      const journal = readFileSync(path.join(workspace, 'fixture-writer-receipts.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((r) => r.confirmation_only);
      assert.deepEqual(
        journal.map((r) => r.turn_id),
        [unrecorded.turn_id],
      );
      save(path.join(workspace, 'result.json'), {
        handoff: unrecorded.id,
        original_turn: unrecorded.turn_id,
        recovered_state: 'unknown',
        original_turn_in_native_journal: true,
        confirmation_attempts_in_native_journal: journal.length,
        extra_native_sends_after_unknown: 0,
        additional_recovery_ticks: 4,
        git_unchanged: true,
      });
      return;
    }
    assert.equal(phase, 'reopen');
    const lost = await row(refs.second);
    const first = await row(refs.first),
      entered = read(path.join(workspace, 'entered.json'));
    assert.equal(lost.state, 'unknown');
    assert.equal(lost.turn_id, entered.turn_id);
    assert.equal(lost.reply, undefined);
    assert.equal(first.state, 'recalled');
    assert.equal(first.turn_id, refs.accepted_turn);
    assert.equal(first.reply, 'accepted');
    assert.equal(count(), 1);
    save(path.join(workspace, 'result.json'), {
      scope: 'isolated fixture processes',
      old_handoff: first.id,
      old_turn: first.turn_id,
      old_accepted_reply_preserved: true,
      interrupted_handoff: lost.id,
      interrupted_turn: entered.turn_id,
      recovered_state: lost.state,
      queued_before_first_send: true,
      accepted_after_process_restart: true,
      unconfirmed_send_entered_once: true,
      successful_confirmations_in_native_journal: count(),
      extra_native_sends_after_unknown: 0,
      additional_recovery_ticks: 4,
      git_unchanged: true,
    });
  } finally {
    await da.close();
  }
}

if (phase === 'run') {
  const cache = path.join(root, 'node_modules/.cache');
  mkdirSync(cache, { recursive: true });
  const tmp = mkdtempSync(path.join(cache, 'handoff-crash-'));
  const before = path.join(tmp, 'adapter-entry');
  const after = path.join(tmp, 'receipt-gap');
  for (const scope of [before, after])
    for (const leaf of ['home', 'repo', 'managed'])
      mkdirSync(path.join(scope, leaf), { recursive: true });
  const pids = [];
  for (const [scope, mode, signal] of [
    [before, 'queue', 'SIGKILL'],
    [before, 'resume', null],
    [before, 'interrupt-send', 'SIGKILL'],
    [before, 'reopen', null],
    [after, 'queue', 'SIGKILL'],
    [after, 'lose-receipt', 'SIGKILL'],
    [after, 'reopen-receipt', null],
  ]) {
    const r = spawnSync(process.execPath, [self, mode, scope, ...(bundle ? [bundle] : [])], {
      env: {
        PATH: path.dirname(process.execPath) + ':/usr/bin:/bin',
        HOME: path.join(scope, 'home'),
        LANG: 'en_US.UTF-8',
      },
      encoding: 'utf8',
      timeout: 35000,
    });
    if (r.error || r.signal !== signal || (!signal && r.status !== 0))
      throw Error(
        mode + ' failed: ' + String(r.error ?? r.stderr).slice(-1000) + '; evidence ' + scope,
      );
    pids.push({
      scope: path.basename(scope),
      phase: mode,
      pid: r.pid,
      exit: r.status,
      signal: r.signal,
    });
  }
  const result = {
    ...read(path.join(before, 'result.json')),
    after_adapter_returns_before_receipt: read(path.join(after, 'result.json')),
    workers: pids,
  };
  assert.equal(new Set(pids.map((x) => x.pid)).size, 7);
  save(path.resolve(arg), result);
  console.log(JSON.stringify(result));
} else {
  await worker(path.resolve(arg));
}
