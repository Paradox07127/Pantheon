import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { startRuntimeOtel } from '../../apps/daemon/dist/runtime-otel.js';
import { eventually, fixture } from '../helpers.js';

it('tails lifecycle events to a local OTLP collector and omits tool contents', async () => {
  const f = await fixture();
  let request: { url?: string; body: string } | undefined;
  const collector = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    request = { url: req.url, body };
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
  const address = collector.address() as { port: number };
  const stop = startRuntimeOtel(f.store, `http://127.0.0.1:${address.port}`, (error) => {
    throw error;
  });
  try {
    f.store.event('agent.tool.completed', f.project, f.project.id, {
      turn_id: 'turn-one',
      tool_call_id: 'tool-one',
      ok: true,
      duration_ms: 8231,
      output: 'private-output',
    });
    f.store.event('agent.message.delta', f.project, f.project.id, { text: 'private-message' });
    f.store.event('trace.evidence_read', f.project, f.project.id, {
      view: 'findings',
      bytes: 418,
      turn_id: 'turn-one',
      evidence: 'private-evidence',
    });
    await eventually(() => request !== undefined);
    expect(request?.url).toBe('/v1/logs');
    expect(request!.body).not.toMatch(/private-output|private-message|private-evidence/);
    expect(JSON.parse(request!.body).resourceLogs[0].scopeLogs[0].logRecords).toEqual([
      expect.objectContaining({
        eventName: 'agent.tool.completed',
        traceId: expect.stringMatching(/^[a-f0-9]{32}$/),
        attributes: expect.arrayContaining([
          { key: 'pantheon.duration_ms', value: { intValue: '8231' } },
          { key: 'pantheon.tool.ok', value: { boolValue: true } },
        ]),
      }),
      expect.objectContaining({
        eventName: 'trace.evidence_read',
        attributes: expect.arrayContaining([
          { key: 'pantheon.analysis.view', value: { stringValue: 'findings' } },
          { key: 'pantheon.analysis.response_bytes', value: { intValue: '418' } },
        ]),
      }),
    ]);
  } finally {
    await stop();
    await new Promise<void>((resolve) => collector.close(() => resolve()));
    await f.close();
  }
});
