import type { McpServerSpec, SessionSpec } from '@pantheon/domain';

interface SessionServers {
  pantheon_mcp?: SessionSpec['pantheon_mcp'];
  mcp_servers?: readonly McpServerSpec[];
}

/** The MCP servers a session starts: the Pantheon channel as 'pantheon' first, then the spec's own. */
export function sessionMcpServers(
  spec: SessionServers,
): (McpServerSpec & Pick<NonNullable<SessionSpec['pantheon_mcp']>, 'ask_tools'>)[] {
  return [
    ...(spec.pantheon_mcp ? [{ name: 'pantheon', ...spec.pantheon_mcp }] : []),
    ...(spec.mcp_servers ?? []),
  ];
}

/** The disabled server names left to deny once the session's own servers are taken out. */
export function deniedMcpServers(spec: SessionServers, disabled: readonly string[]): string[] {
  return disabled
    .filter((name) => !spec.pantheon_mcp || name !== 'pantheon')
    .filter((name) => !(spec.mcp_servers ?? []).some((server) => server.name === name));
}
