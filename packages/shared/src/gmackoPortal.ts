import { GmackoPortalHostedServer, type ServerSettings } from "@t3tools/contracts/settings";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import {
  isValidMcpServerName,
  type McpServerConfig,
  type McpServerProjectOverride,
} from "@t3tools/contracts/agentTools";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

export const GMACKO_SERVER = "gmacko";

/** A saved machine configuration takes precedence even when it is disabled or signed out. */
export function allowsSharedGmackoPortal(
  settings: Pick<ServerSettings, "mcpServers" | "disabledAgentMcpServers">,
  policy: ManagedPolicySummary | undefined,
) {
  return (
    policy?.limits?.connect !== false &&
    !isManagedSettingPath(policy, `mcpServers.${GMACKO_SERVER}`) &&
    settings.mcpServers[GMACKO_SERVER] === undefined &&
    !settings.disabledAgentMcpServers.includes(GMACKO_SERVER)
  );
}

export function isGmackoMachineServer(
  name: string,
  server: McpServerConfig | undefined,
): server is McpServerConfig {
  if (!server?.enabled || server.plugin || name === GMACKO_SERVER || !isValidMcpServerName(name)) {
    return false;
  }
  const { transport } = server;
  if (transport.type === "stdio") return true;
  if (transport.oauth || transport.auth || /[{}\\\s]/u.test(transport.url)) return false;
  try {
    const url = new URL(transport.url);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    );
  } catch {
    return false;
  }
}

const validHostedPin = Schema.is(GmackoPortalHostedServer);

export function isGmackoHostedServer(
  pin: GmackoPortalHostedServer,
  server: McpServerConfig | McpServerProjectOverride | undefined,
  portalOrigin?: string,
): server is McpServerConfig {
  if (!validHostedPin(pin) || !server?.enabled || ("plugin" in server && server.plugin))
    return false;
  const transport = server.transport;
  return (
    transport?.type === "http" &&
    transport.url === pin.url &&
    new URL(pin.url).origin !== portalOrigin &&
    !transport.auth &&
    !transport.oauth &&
    transport.headers.some(({ value, sensitive }) =>
      sensitive ? value.trim() !== "" : /\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}/u.test(value),
    )
  );
}

export function approvedGmackoServer(
  settings: ServerSettings,
  name: string,
  projectId?: ProjectId,
): McpServerConfig | undefined {
  const local = settings.mcpServers[name];
  const override =
    projectId === undefined
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.mcpServers?.[name];
  if (override?.enabled === false || local?.plugin) return undefined;
  if (name === GMACKO_SERVER) {
    return !override?.transport && gmackoPortalConnection(local)?.enabled ? local : undefined;
  }
  if (
    !override?.transport &&
    settings.gmackoPortalMachineServers?.includes(name) &&
    isGmackoMachineServer(name, local)
  ) {
    return local;
  }
  // A project transport has its own credentials, even when the environment uses the same URL.
  const owner = override?.transport ? projectId : undefined;
  const server = override?.transport ? override : local;
  for (const pin of settings.gmackoPortalHostedServers ?? []) {
    if (pin.name !== name || pin.projectId !== owner) continue;
    const portal = gmackoPortalConnection(settings.mcpServers[GMACKO_SERVER]);
    if (isGmackoHostedServer(pin, server, portal?.origin)) return server;
  }
  return undefined;
}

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
