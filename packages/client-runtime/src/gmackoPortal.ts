import type { McpServerConfig } from "@t3tools/contracts";

export const GMACKO_PORTAL_NAME = "Gmacko Portal MCP";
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

export function gmackoPortalConfig(
  input: {
    readonly origin: string;
    readonly clientId: string;
    readonly manage: boolean;
    readonly fleet: boolean;
    readonly orchestrate: boolean;
  },
  enabled = true,
) {
  const scopes = ["portal:read", "portal:call"];
  if (input.manage) scopes.push("portal:manage");
  if (input.fleet) scopes.push("fleet:read");
  if (input.fleet && input.orchestrate) scopes.push("fleet:manage");
  const clientId = input.clientId.trim();
  return {
    enabled,
    transport: {
      type: "http",
      url: input.origin + "/mcp",
      headers: [],
      auth: { type: "oauth", scopes, ...(clientId ? { clientId } : {}) },
    },
  } satisfies McpServerConfig;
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
