import type { McpServerConfig } from "@t3tools/contracts";

export const GMACKO_SERVER = "gmacko";

export function gmackoPortalOrigin(address: string): string | null {
  const value = address.trim();
  if (!/^https:\/\/[^\s/?#@\\{}]+(?:\/mcp|\/)?$/iu.test(value)) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

const portalScopes = new Set([
  "portal:read",
  "portal:call",
  "portal:manage",
  "fleet:read",
  "fleet:manage",
]);

export function gmackoPortalConnection(server: McpServerConfig | undefined) {
  if (server === undefined || server.plugin !== undefined) return null;
  const { transport } = server;
  if (
    transport.type !== "http" ||
    transport.headers.length !== 0 ||
    transport.oauth !== undefined ||
    transport.auth === undefined
  )
    return null;
  const { scopes } = transport.auth;
  if (
    !scopes.includes("portal:read") ||
    !scopes.includes("portal:call") ||
    (scopes.includes("fleet:manage") && !scopes.includes("fleet:read")) ||
    scopes.some((scope) => !portalScopes.has(scope))
  )
    return null;
  const origin = gmackoPortalOrigin(transport.url);
  if (!origin || !transport.url.endsWith("/mcp")) return null;
  return {
    origin,
    enabled: server.enabled,
    scopes,
    clientId: transport.auth.clientId,
  };
}
