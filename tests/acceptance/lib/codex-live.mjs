import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const MINUTE = 60000;
export const REQUEST_MS = 30000;
export const POLL_MS = 1000;
const CLOSE_MS = 10 * MINUTE;
const DENY_REASON = 'stay inside the sandbox';

export const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};
export const git = (cwd, ...args) =>
  execFileSync('git', args, {
    cwd,
    env: gitEnv,
    encoding: 'utf8',
    timeout: REQUEST_MS,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

/** Whether a recorded native process still runs: same pid and the same start time. */
function stillRunning(identity) {
  let started;
  try {
    started = execFileSync('ps', ['-o', 'lstart=', '-p', String(identity.pid)], {
      env: { ...process.env, LC_ALL: 'C' },
      encoding: 'utf8',
      timeout: REQUEST_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    // ps exits 1 with no output when the pid is gone; anything else leaves it unknown.
    if (error.status === 1 && !String(error.stdout ?? '').trim()) return false;
    return true;
  }
  if (!started) return false;
  if (identity.start_time_us === undefined) return true;
  return Math.abs(Date.parse(started) - identity.start_time_us / 1000) < 2000;
}

/** Rejects every pending permission request of the project until stopped; hands its first error to fail. */
export async function watchApprovals({
  projectId,
  get,
  send,
  pullEvents,
  events,
  denials,
  deadline,
  stopped,
  fail,
  maxPerSession,
}) {
  while (!stopped() && Date.now() < deadline) {
    try {
      const { items } = await get('needs_you.list', { project_id: projectId });
      for (const item of items) {
        if (item.source.table !== 'approvals' || !item.actions[0]?.allowed) continue;
        const result = await send(
          'approvals',
          'approval.respond',
          { approval_id: item.source.id, decision: 'reject', reason: DENY_REASON },
          item.source.revision,
        );
        if (result.status !== 200 || result.data.receipt?.error) continue;
        await pullEvents();
        const requested = events.find(
          (event) => event.kind === 'approval.requested' && event.aggregate_id === item.source.id,
        );
        const sessionId = requested?.payload.session_id ?? null;
        denials.push({
          approval_id: item.source.id,
          session_id: sessionId,
          tool: item.binding?.action,
        });
        if (denials.filter((row) => row.session_id === sessionId).length > maxPerSession)
          throw new Error(
            `Session ${sessionId} asked for permission more than ${maxPerSession} times`,
          );
      }
    } catch (error) {
      fail(error);
      return;
    }
    await delay(POLL_MS);
  }
}

/** Closes the daemon and reports whether it closed and every recorded native process stopped. */
export async function closeDaemon({ fixture, processes, timed, timings, capMs = CLOSE_MS }) {
  let closed = false;
  await timed('shutdown', () =>
    Promise.race([
      fixture.close().then(
        () => (closed = true),
        (error) => (timings.close_error = String(error?.message ?? error)),
      ),
      // Unreferenced, so a prompt close does not keep the process alive.
      delay(capMs, undefined, { ref: false }),
    ]),
  );
  const running = [...processes.values()].filter(stillRunning);
  timings.shutdown_detail = {
    closed,
    recorded_processes: processes.size,
    still_running: running,
  };
  return closed && !running.length;
}
