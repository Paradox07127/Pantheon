import {
  command,
  USER_PRINCIPAL_ID,
  type BridgeResult,
  type Command,
  type CommandType,
  type DesktopBridge,
} from '@pantheon/protocol';
import { useBoard } from './board';
import { ipcFailed, NO_BRIDGE } from './workbench-sessions';

export function viaBridge<T>(
  call: (bridge: DesktopBridge) => Promise<BridgeResult<T>>,
): Promise<BridgeResult<T>> {
  const bridge = window.pantheon;
  if (!bridge) return Promise.resolve({ ok: false, error: NO_BRIDGE });
  return call(bridge).catch(ipcFailed);
}

export async function sendCommand(sent: Command, refresh = true): Promise<BridgeResult<unknown>> {
  const result = await viaBridge((bridge) => bridge.command(sent));
  if (!refresh) return result;
  if (result.ok || ['revision_conflict', 'command_timeout'].includes(result.error.code))
    useBoard.getState().refresh();
  return result;
}

export function runCommand(
  type: CommandType,
  input: Record<string, unknown>,
  expected_revision: number | null,
  { refresh = true, idempotencyKey }: { refresh?: boolean; idempotencyKey?: string } = {},
): Promise<BridgeResult<unknown>> {
  return sendCommand(
    command(USER_PRINCIPAL_ID, type, input, expected_revision, idempotencyKey),
    refresh,
  );
}
