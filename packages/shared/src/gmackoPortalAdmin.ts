import {
  type GmackoPortalConnection,
  type GmackoPortalInput,
  GmackoPortalStatus,
} from "@t3tools/contracts/agentTools";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/** The shared machine grant excludes account administration and peer routing. */
export const portalMachineTools: ReadonlySet<string> = new Set([
  "portal_search_tools",
  "portal_describe",
  "portal_call",
  "code_mode",
  "search",
  "execute",
  "send_feedback",
]);

const supportsReadStart = Schema.is(
  Schema.Struct({
    properties: Schema.Struct({
      startWithReads: Schema.Struct({ type: Schema.Literal("boolean") }),
    }),
  }),
);
// Older portals update the entire connection. Never send a tool change to one.
const supportsToolUpdate = Schema.is(
  Schema.Struct({
    properties: Schema.Struct({ tool: Schema.Struct({ type: Schema.Literal("string") }) }),
  }),
);
// Runway writes stay off until its installation is qualified, so T3 only turns on its reads.
function canEnableTool(id: string, tool: string) {
  return id !== "runway" || tool === "relay_release_plan" || tool === "relay_release_status";
}

const actions = {
  connection: "portal_connection_update",
  tool: "portal_connection_update",
  environment: "portal_environment_update",
  revoke: "portal_grant_revoke",
} as const;

/** Agents change a portal only through T3's own tools, which ask before turning a tool on. */
export const portalAdminTools: ReadonlySet<string> = new Set(Object.values(actions));

/** Use both the requested scopes and the live portal catalog, never flags supplied by portal_status. */
export function portalCapabilities(
  scopes: readonly string[],
  tools: ReadonlyArray<{ readonly name: string; readonly inputSchema: unknown }>,
) {
  const names = new Set(tools.map((tool) => tool.name));
  if (!names.has("portal_status")) return null;
  const updateSchema = tools.find((tool) => tool.name === actions.connection)?.inputSchema;
  const connection = scopes.includes("portal:manage") && names.has(actions.connection);
  return {
    connection,
    tool: connection && supportsToolUpdate(updateSchema),
    startWithReads: connection && supportsReadStart(updateSchema),
    environment: scopes.includes("fleet:manage") && names.has(actions.environment),
    revoke: scopes.includes("portal:manage") && names.has(actions.revoke),
  };
}

type Capabilities = NonNullable<ReturnType<typeof portalCapabilities>>;

export function portalUpdate(
  input: Exclude<GmackoPortalInput, { action: "status" }>,
  allowed: Capabilities,
) {
  if (!allowed[input.action]) return null;
  if (input.action === "tool" && input.enabled && !canEnableTool(input.id, input.tool)) return null;
  const allTools = input.action === "connection" && input.enabled && input.allTools === true;
  const startWithReads = input.action === "connection" && input.enabled && !allTools;
  if (startWithReads && !allowed.startWithReads) return null;
  // Only a portal that keeps per-tool pauses leaves the person's paused tools paused.
  if (allTools && (!allowed.tool || input.id === "runway")) return null;
  return {
    name: actions[input.action],
    arguments: {
      id: input.id,
      ...(input.action === "revoke" ? {} : { enabled: input.enabled }),
      ...(input.action === "tool" ? { tool: input.tool } : {}),
      ...(startWithReads ? { startWithReads: true } : {}),
    },
  };
}

const decodeStatus = Schema.decodeUnknownOption(GmackoPortalStatus);

export function decodePortalStatus(endpoint: string, value: unknown, allowed: Capabilities) {
  if (!Predicate.isObject(value) || !("endpoint" in value) || value.endpoint !== endpoint) {
    return null;
  }
  return Option.getOrNull(
    decodeStatus({
      ...value,
      canManageConnections: allowed.connection,
      canEnableConnections: allowed.startWithReads,
      canManageTools: allowed.tool,
      canManageEnvironments: allowed.environment,
      canRevoke: allowed.revoke,
    }),
  );
}

/** A policy restriction can hide a tool even though the account owner has not paused it. */
export function portalTools(
  { canManageTools, gatekeeper }: Pick<GmackoPortalStatus, "canManageTools" | "gatekeeper">,
  connection: GmackoPortalConnection,
) {
  const paused = new Set(connection.pausedTools);
  const eligible = connection.eligibleTools && new Set(connection.eligibleTools);
  const canChange =
    canManageTools === true && connection.enabled && connection.pausedTools !== undefined;
  return connection.tools.map((name) => {
    const isPaused = paused.has(name);
    const availability = !connection.enabled
      ? "disabled"
      : isPaused
        ? "paused"
        : gatekeeper?.reviewRequired ||
            gatekeeper?.connected === false ||
            (eligible && !eligible.has(name))
          ? "restricted"
          : !eligible && gatekeeper
            ? "unknown"
            : "available";
    return {
      name,
      availability,
      effect:
        connection.effects && Object.hasOwn(connection.effects, name)
          ? connection.effects[name]
          : undefined,
      // Only the explicit pause list authorizes a pause/resume control, even on older servers.
      enabled: canChange && (!isPaused || canEnableTool(connection.id, name)) ? !isPaused : null,
    } as const;
  });
}
