import {
  command,
  USER_PRINCIPAL_ID,
  type BridgeResult,
  type CommandType,
} from '@pantheon/protocol';
import { useBoard } from './board';
import { ipcFailed, NO_BRIDGE } from './workbench-sessions';

/** Sends a command; `refresh: false` is for commands that only read and leave the board alone. */
export async function runCommand(
  type: CommandType,
  input: Record<string, unknown>,
  expected_revision: number | null,
  { refresh = true }: { refresh?: boolean } = {},
): Promise<BridgeResult<unknown>> {
  const bridge = window.pantheon;
  if (!bridge) return { ok: false, error: NO_BRIDGE };
  const result = await bridge
    .command(command(USER_PRINCIPAL_ID, type, input, expected_revision))
    .catch(ipcFailed);
  if (!refresh) return result;
  // A timed-out command may still commit in the daemon, so the board decides what happened.
  if (result.ok || ['revision_conflict', 'command_timeout'].includes(result.error.code))
    useBoard.getState().refresh();
  return result;
}
