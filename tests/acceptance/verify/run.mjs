// Runs drivers one after another, writes <runDir>/results.json and appends to <runDir>/history.jsonl.
//   node run.mjs <runDir> [entry ids…]                                  no ids: every driver in drivers/
//   node run.mjs --boot [--out <runDir>] [--size WxH] [entry ids…]    starts boot.mjs first, stops it after
// Exit code: 0 when every driver passes, 1 on any fail or error, 2 when boot does not come up.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { appendFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const drivers = fileURLToPath(new URL('./drivers/', import.meta.url));
const bootScript = fileURLToPath(new URL('./boot.mjs', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

const args = process.argv.slice(2);
const available = readdirSync(drivers)
  .filter((name) => name.endsWith('.mjs'))
  .map((name) => name.slice(0, -4));
let runDir;
let asked;
const bootArgs = [];
if (args[0] === '--boot') {
  asked = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--out' || args[i] === '--size') {
      if (!args[i + 1]) throw new Error(`Missing value for ${args[i]}`);
      bootArgs.push(args[i], args[++i]);
    } else asked.push(args[i]);
  }
  if (
    !asked.length ||
    asked.some((id) =>
      [
        'project.delivery',
        'project.delivery-automation',
        'project.delivery-handoff',
        'project.bot-delivery',
      ].includes(id),
    )
  )
    bootArgs.push('--with-delivery-writer');
  if (!asked.length || asked.includes('project.delivery-handoff'))
    bootArgs.push('--with-handoff-writer');
} else {
  [runDir, ...asked] = args;
  if (!runDir) throw new Error('Specify a fixture run directory or --boot');
}

const ids = asked.length ? [...new Set(asked)] : available;
const unknown = ids.filter((id) => !available.includes(id));
if (unknown.length) throw new Error(`Unknown acceptance drivers: ${unknown.join(', ')}`);
if (!ids.length) throw new Error('No acceptance drivers found');

const boot = args[0] === '--boot' ? await startBoot(bootArgs) : null;
let exitCode = 1;
try {
  exitCode = await runDrivers(boot?.runDir ?? runDir, ids);
} finally {
  if (boot) {
    const cleanup = await boot.stop();
    console.log(cleanup.message);
    if (!cleanup.ok) exitCode = 1;
  }
}
process.exitCode = exitCode;

async function runDrivers(runDir, ids) {
  const results = [];
  for (const id of ids) {
    const started = Date.now();
    const { code, stdout, stderr } = await new Promise((resolve) =>
      execFile(
        process.execPath,
        [path.join(drivers, `${id}.mjs`), runDir],
        { maxBuffer: 1 << 26, timeout: 180_000 },
        (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }),
      ),
    );
    let output = null;
    try {
      output = JSON.parse(stdout);
    } catch {}
    const receipt =
      output?.id === id &&
      Array.isArray(output.checks) &&
      output.checks.length > 0 &&
      output.checks.every(
        (check) => typeof check?.what === 'string' && typeof check.ok === 'boolean',
      ) &&
      Array.isArray(output.errors);
    const failed = receipt ? output.checks.filter((c) => !c.ok).map((c) => c.what) : [];
    const result =
      code !== 0 || !receipt ? 'error' : failed.length || output.errors.length ? 'fail' : 'pass';
    const thrown =
      stderr
        .split('\n')
        .find((line) => /^\w*Error:/.test(line))
        ?.trim() ||
      stderr.trim().slice(0, 300) ||
      (code !== 0
        ? `Driver exited with ${code}`
        : receipt
          ? ''
          : 'Invalid or empty driver receipt');
    results.push({
      id,
      result,
      failed,
      errors: output?.errors ?? [],
      thrown,
      exit: code,
      ms: Date.now() - started,
      output,
    });
    console.log(
      [
        id,
        result,
        `${Date.now() - started}ms`,
        failed.length ? JSON.stringify(failed) : '',
        result === 'error' ? thrown.slice(0, 300) : '',
      ]
        .filter(Boolean)
        .join('  '),
    );
  }
  writeFileSync(path.join(runDir, 'results.json'), JSON.stringify(results, null, 2));

  const at = new Date().toISOString();
  const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRoot })
    .toString()
    .trim();
  appendFileSync(
    path.join(runDir, 'history.jsonl'),
    results
      .map(({ id, result, failed }) => JSON.stringify({ at, commit, id, result, failed }) + '\n')
      .join(''),
  );

  return results.every((r) => r.result === 'pass') ? 0 : 1;
}

/** Starts boot.mjs and waits for its READY line; exits 2 with boot's output when it does not come. */
async function startBoot(bootArgs) {
  const child = spawn(process.execPath, [bootScript, ...bootArgs], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let stdout = '';
  const waiters = new Set();
  const notify = () => waiters.forEach((w) => w());
  child.stdout.on('data', (chunk) => {
    output += chunk;
    stdout += chunk;
    notify();
  });
  child.stderr.on('data', (chunk) => (output += chunk));
  let exited = false;
  let exitCode;
  child.on('close', (code) => {
    exitCode = code;
    exited = true;
    notify();
  });
  /** Resolves with the first stdout line matching `pattern`, or null on exit or after `ms`. */
  const waitLine = (pattern, ms) =>
    new Promise((resolve) => {
      const check = () => {
        // The last piece may be a line still being written.
        const line = stdout
          .split('\n')
          .slice(0, -1)
          .find((l) => pattern.test(l));
        if (line || exited) {
          clearTimeout(timer);
          waiters.delete(check);
          resolve(line ?? null);
        }
      };
      const timer = setTimeout(() => {
        waiters.delete(check);
        resolve(null);
      }, ms);
      waiters.add(check);
      check();
    });

  const ready = await waitLine(/^READY /, 120_000);
  if (!ready) {
    if (!exited) child.kill('SIGTERM');
    console.error(
      `Desktop fixture ${exited ? 'exited before READY' : 'did not report READY in time'}:\n${output}`,
    );
    process.exit(2);
  }
  return {
    runDir: ready.slice('READY '.length).trim(),
    stop: async () => {
      if (exited) return { ok: false, message: `Desktop fixture exited early (${exitCode})` };
      child.kill('SIGTERM');
      const stopped = await waitLine(/^STOPPED/, 30_000);
      if (!stopped && !exited) child.kill('SIGKILL');
      return {
        ok: stopped !== null,
        message: stopped ?? 'Desktop fixture did not confirm cleanup',
      };
    },
  };
}
