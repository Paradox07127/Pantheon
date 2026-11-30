import type { PermissionMode } from '@pantheon/domain';

export interface AcpProfile {
  binary: string;
  args: string[];
  listArgs?: string[];
  permissionModes?: PermissionMode[];
  permissionEnv?: (mode: PermissionMode) => Record<string, string>;
  sandboxPatch?: (mode: PermissionMode, writableRoots: string[]) => string | undefined;
  handleRequest?: (request: {
    method: string;
    params?: Record<string, unknown>;
  }) => { result: unknown } | { error: { code: number; message: string } } | undefined;
}

export const acpProfiles: Record<string, AcpProfile> = {
  grok: {
    binary: 'grok',
    args: ['--permission-mode', 'default', 'agent', 'stdio'],
  },
  agy: {
    binary: 'agy',
    args: ['acp'],
  },
  dsh: {
    binary: 'dsh',
    args: ['--profile', 'acp'],
    permissionModes: ['plan', 'auto_edit', 'full_access'],
    permissionEnv: (mode) => ({
      DSH_PERMISSION_MODE:
        mode === 'plan'
          ? 'read-only'
          : mode === 'full_access'
            ? 'danger-full-access'
            : 'workspace-write',
    }),
    sandboxPatch: (mode, roots) =>
      mode === 'plan'
        ? undefined
        : [
            '- id: sandbox-policy',
            '  config:',
            "    mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'",
            '    workspaceRoot: !!js process.cwd()',
            '    additionalWritableRoots:',
            ...roots.map((root) => `      - ${JSON.stringify(root)}`),
            '',
          ].join('\n'),
  },
  muse: {
    binary: 'muse',
    args: ['acp'],
    listArgs: ['--no-session-log'],
  },
  cursor: { binary: 'cursor-agent', args: ['acp'] },
  copilot: { binary: 'copilot', args: ['--acp'] },
  gemini: { binary: 'gemini', args: ['--acp'] },
  kilo: { binary: 'kilo', args: ['acp'] },
  cline: { binary: 'cline', args: ['--acp'] },
  qwen: { binary: 'qwen', args: ['--acp'] },
  kimi: { binary: 'kimi', args: ['acp'] },
  goose: { binary: 'goose', args: ['acp'] },
  openhands: { binary: 'openhands', args: ['acp'] },
  auggie: { binary: 'auggie', args: ['--acp'] },
  kiro: { binary: 'kiro-cli', args: ['acp'] },
  junie: { binary: 'junie', args: ['--acp', 'true'] },
  devin: { binary: 'devin', args: ['acp'] },
  vibe: { binary: 'vibe-acp', args: [] },
  hermes: { binary: 'hermes', args: ['acp'] },
  omp: { binary: 'omp', args: ['acp'] },
  codebuddy: { binary: 'codebuddy', args: ['--acp'] },
  droid: { binary: 'droid', args: ['exec', '--output-format', 'acp-daemon'] },
  qoder: { binary: 'qodercli', args: ['--acp'] },
};
