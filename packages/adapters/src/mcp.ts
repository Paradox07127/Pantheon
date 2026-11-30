import type { McpServerSpec, SessionSpec } from '@pantheon/domain';

interface SessionServers {
  pantheon_mcp?: SessionSpec['pantheon_mcp'];
  mcp_servers?: readonly McpServerSpec[];
}

export function sessionMcpServers(
  spec: SessionServers,
): (McpServerSpec & Pick<NonNullable<SessionSpec['pantheon_mcp']>, 'ask_tools'>)[] {
  return [
    ...(spec.pantheon_mcp ? [{ name: 'pantheon', ...spec.pantheon_mcp }] : []),
    ...(spec.mcp_servers ?? []),
  ];
}

export function deniedMcpServers(spec: SessionServers, disabled: readonly string[]): string[] {
  return disabled
    .filter((name) => !spec.pantheon_mcp || name !== 'pantheon')
    .filter((name) => !(spec.mcp_servers ?? []).some((server) => server.name === name));
}
