import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  JsonRpcProcess,
  remoteSpawn,
  validateSessionSpec,
} from '../../packages/adapters/src/process.js';
import { NATIVE_ENV_ALLOWLIST, type RemoteLaunch, type SessionSpec } from '@pantheon/domain';
import { psUsable } from '../helpers.js';

const fakeSsh = fileURLToPath(new URL('./fake-ssh.mjs', import.meta.url));
const shell: RemoteLaunch = { transport: ['/bin/sh', '-c'], binary: process.execPath };
const roots: string[] = [];
const closers: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of closers.splice(0)) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-remote-'));
  roots.push(root);
  return root;
}

function remoteSpec(root: string, remote: RemoteLaunch, overrides: Partial<SessionSpec> = {}) {
  const spec: SessionSpec = {
    platform_session_id: 'remote-session',
    project_id: 'remote-project',
    runtime: 'remote-runtime',
    device_id: 'studio',
    remote,
    role: 'writer',
    cwd: root,
    env_allowlist: NATIVE_ENV_ALLOWLIST,
    skills: [],
    mcp_servers: [],
    budget: { max_turns: 1, wall_time_ms: 60000 },
    ...overrides,
  };
  return spec;
}

/** As the device stop check counts it: an exited process nobody has reaped is not running. */
function running(pid: number): boolean {
  const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout;
  return /^\s*[^Z\s]/.test(state);
}

/**
 * A device runtime that starts a tool, then serves stdin until EOF; the transport detaches it.
 * stderrDelay holds back the device's standard error, which reports its process group. With
 * unreaped, a holder outside the group keeps an exited child in it, as an init that does not reap.
 */
async function deviceRuntime(
  root: string,
  plainTransport: string[],
  { stderrDelay = 0, unreaped = false } = {},
) {
  const toolPid = path.join(root, 'tool.pid');
  const holderPid = path.join(root, 'holder.pid');
  const holder = `perl -MPOSIX=setpgid -e '$g = getpgrp; exit if fork; setpgid(0, 0); if (!fork) { setpgid(0, $g); exit } select(undef, undef, undef, 0.2); open(my $f, ">", shift); print $f "$$"; close $f; sleep 20' '${holderPid}' </dev/null >/dev/null 2>&1;`;
  const rpc = new JsonRpcProcess(
    '/bin/sh',
    ['-c', `sleep 20 & echo $! > '${toolPid}'; ${unreaped ? holder : ''} exec cat`],
    undefined,
    undefined,
    {},
    {
      remote: {
        transport: [process.execPath, fakeSsh, root, String(stderrDelay)],
        plain_transport: plainTransport,
        binary: '/bin/sh',
      },
    },
  );
  rpc.on('protocolError', () => {});
  if (unreaped) {
    const pid = await written(holderPid);
    closers.push(async () => process.kill(pid, 'SIGKILL'));
  }
  return { rpc, tool: await written(toolPid) };
}

function written(pidFile: string): Promise<number> {
  return vi.waitFor(() => {
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(pid).toBeGreaterThan(0);
    return pid;
  });
}

async function output(child: ChildProcess): Promise<string> {
  let text = '';
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
  await new Promise((resolve, reject) => {
    child.once('close', resolve);
    child.once('error', reject);
  });
  return text;
}

describe('remote runtime launch', () => {
  it('passes every argument through the device shell byte for byte', async () => {
    const values = [
      'two words',
      "it's",
      'say "hi"',
      '$HOME',
      '`whoami`',
      'line one\nline two',
      "'\\''",
    ];
    const launch = remoteSpawn(shell, '/usr/bin/printf', ['%s', ...values], undefined, {});
    expect(launch.command).toBe('/bin/sh');
    const child = spawn(launch.command, launch.args, { stdio: ['ignore', 'pipe', 'pipe'] });
    expect(await output(child)).toBe(values.join(''));
  });

  it.skipIf(!psUsable).each([
    { name: 'reported at once', options: {} },
    { name: 'reported after the stop starts', options: { stderrDelay: 500 } },
    { name: 'holding an exited member nobody reaps', options: { unreaped: true } },
  ])('stops the device processes before it confirms a stop: group $name', async ({ options }) => {
    const { rpc, tool } = await deviceRuntime(tempRoot(), ['/bin/sh', '-c'], options);
    const receipt = await rpc.close(Date.now() + 5000);
    expect(running(tool)).toBe(false);
    expect(receipt.stopped).toBe(true);
  });

  it('accepts another device only with launch details and no backend key', () => {
    const root = os.tmpdir();
    expect(() => validateSessionSpec(remoteSpec(root, shell, { remote: undefined }), 'v')).toThrow(
      /Cannot honor/,
    );
    expect(() => validateSessionSpec(remoteSpec(root, shell), 'v')).not.toThrow();
    expect(() =>
      validateSessionSpec(
        remoteSpec(root, shell, {
          backend: { id: 'b', protocol: 'anthropic', base_url: 'http://x', api_key: 'secret' },
        }),
        'v',
      ),
    ).toThrow(/backend on a remote device/);
    expect(() => validateSessionSpec(remoteSpec(root, shell, { device_id: 'local' }), 'v')).toThrow(
      /Cannot honor/,
    );
  });
});
