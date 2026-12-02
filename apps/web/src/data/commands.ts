import {
  command,
  USER_PRINCIPAL_ID,
  type BridgeResult,
  type CommandType,
} from '@pantheon/protocol';
import { useBoard } from './board';
import { ipcFailed, NO_BRIDGE } from './workbench-sessions';

export async function runCommand(
  type: CommandType,
  input: Record<string, unknown>,
  expected_revision: number | null,
  { refresh = true, idempotencyKey }: { refresh?: boolean; idempotencyKey?: string } = {},
): Promise<BridgeResult<unknown>> {
  const bridge = window.pantheon;
  if (!bridge) return { ok: false, error: NO_BRIDGE };
  const result = await bridge
    .command(command(USER_PRINCIPAL_ID, type, input, expected_revision, idempotencyKey))
    .catch(ipcFailed);
  if (!refresh) return result;
  if (result.ok || ['revision_conflict', 'command_timeout'].includes(result.error.code))
    useBoard.getState().refresh();
  return result;
}
