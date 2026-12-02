import { it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { terminate } from '../../packages/adapters/dist/process.js';
import path from 'node:path';
import os from 'node:os';
import { JsonRpcProcess, nativeEnvironment } from '@pantheon/adapters';

it('does not inherit API billing or permission override variables', () => {
  const old = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'test-only';
  try {
    expect(nativeEnvironment().OPENAI_API_KEY).toBeUndefined();
    expect(nativeEnvironment().HOME).toBe(process.env.HOME);
  } finally {
    if (old === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = old;
  }
});
it('correlates protocol responses, declines server requests and rejects pending calls on exit', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pantheon-rpc-')),
    file = path.join(root, 'server.cjs');
  writeFileSync(
    file,
    `const rl=require('node:readline').createInterface({input:process.stdin});rl.on('line',line=>{const m=JSON.parse(line);if(m.method==='initialize')process.stdout.write(JSON.stringify({id:m.id,result:{userAgent:'fixture'}})+'\\n');if(m.method==='probe'){process.stdout.write(JSON.stringify({id:99,method:'item/commandExecution/requestApproval',params:{}})+'\\n');process.stdout.write(JSON.stringify({id:m.id,result:{ok:true}})+'\\n');}});`,
  );
  const rpc = new JsonRpcProcess(process.execPath, [file], root);
  try {
    expect(await rpc.initialize()).toMatchObject({ userAgent: 'fixture' });
    const denied: unknown[] = [];
    rpc.on('deniedRequest', (e) => denied.push(e));
    expect(await rpc.request('probe')).toEqual({ ok: true });
    expect(denied).toHaveLength(1);
    const pending = rpc.request('never-replies');
    const assertion = expect(pending).rejects.toThrow(/closed/);
    await rpc.close();
    await assertion;
  } finally {
    await rpc.close();
    rmSync(root, { recursive: true, force: true });
  }
});
it('never signals a group after observing ESRCH even while transport close is pending', async () => {
  const child = spawn(process.execPath, ['-e', ''], {
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  await new Promise<void>((resolve) => child.once('close', () => resolve()));
  const kill = vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
    if (signal === 0) throw Object.assign(new Error('group exited'), { code: 'ESRCH' });
    return true;
  });
  try {
    const pending = new Promise(() => {});
    const receipt = await terminate(child, pending, Date.now() + 40);
    await terminate(child, pending, Date.now() + 40);
    expect(
      kill.mock.calls.filter(([pid, signal]) => pid === -child.pid! && signal !== 0),
      'ESRCH must permanently fence signals',
    ).toEqual([]);
    expect(receipt.stopped, 'an open transport is not a confirmed stop').toBe(false);
  } finally {
    kill.mockRestore();
  }
});
