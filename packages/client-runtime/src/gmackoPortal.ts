import { type McpServerConfig } from "@t3tools/contracts/agentTools";

export const GMACKO_PORTAL_NAME = "Gmacko Portal MCP";
export {
  GMACKO_SERVER,
  gmackoPortalConnection,
  gmackoPortalOrigin,
} from "@t3tools/shared/gmackoPortal";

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

export { createReleaseTracker, releasePresentation, releaseTrackers } from "./gmackoRelease.ts";
