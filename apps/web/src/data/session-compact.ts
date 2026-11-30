import type { BridgeResult } from '@pantheon/protocol';
import { runCommand } from './commands';

export const compactSession = (
  sessionId: string,
  instructions: string,
  revision: number,
): Promise<BridgeResult<unknown>> =>
  runCommand(
    'session.compact',
    { session_id: sessionId, ...(instructions ? { instructions } : {}) },
    revision,
  );
