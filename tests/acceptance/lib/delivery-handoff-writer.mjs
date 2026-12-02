import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import path from 'node:path';

export function deliveryHandoffWriter(
  FixtureAdapter,
  workspace,
  modes = ['write-attempt', 'decline', 'recall', 'accept', 'repair'],
) {
  const writer = new FixtureAdapter();
  writer.name = 'fixture-writer';
  const send = writer.send.bind(writer);
  const perSession = new Map();
  const journal = path.join(workspace, 'fixture-writer-receipts.jsonl');
  return Object.assign(writer, {
    async send(handle, turn) {
      const record = {
        session_id: handle.platform_session_id,
        turn_id: turn.turn_id,
        read_only: turn.read_only === true,
        confirmation_only: turn.confirmation_only === true,
      };
      if (!turn.confirmation_only) {
        appendFileSync(journal, JSON.stringify(record) + '\n', { mode: 0o600 });
        return send(handle, turn);
      }
      if (!record.read_only)
        throw new Error('Confirmation turn reached the fixture with write access');
      const nonce = /\bACCEPT[ \t]+([a-zA-Z0-9_-]{16,})\b/.exec(turn.input)?.[1];
      if (!nonce || !turn.input.includes('DECLINE ' + nonce))
        throw new Error('Confirmation turn has no matching acceptance and refusal tokens');
      const ordinal = (perSession.get(record.session_id) ?? 0) + 1;
      perSession.set(record.session_id, ordinal);
      const digest = createHash('sha256').update(nonce).digest('hex');
      const mode = modes[ordinal - 1] ?? 'accept';
      const reply = (mode === 'decline' ? 'DECLINE ' : 'ACCEPT ') + nonce;
      const steps =
        mode === 'write-attempt'
          ? [{ write: { path: 'unauthorized.txt', text: 'This must never be written.' } }]
          : [
              { wait: mode === 'recall' ? 2400 : 100 },
              { say: reply.slice(0, 4) },
              { say: reply.slice(4) },
            ];
      appendFileSync(journal, JSON.stringify({ ...record, mode, nonce_sha256: digest }) + '\n', {
        mode: 0o600,
      });
      return send(handle, { ...turn, input: 'fixture-script\n' + JSON.stringify(steps) });
    },
  });
}
