import type { WorkbenchSession } from '@pantheon/protocol';

export const waitingSessions = (sessions: readonly WorkbenchSession[]): WorkbenchSession[] =>
  sessions.filter((s) => s.state === 'waiting');
