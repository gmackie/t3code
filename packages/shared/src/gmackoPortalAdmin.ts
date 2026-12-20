import { type GmackoPortalInput, GmackoPortalStatus } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/** The shared machine grant excludes account administration and peer routing. */
export const portalMachineTools: ReadonlySet<string> = new Set([
  "portal_search_tools",
  "portal_describe",
  "portal_call",
  "code_mode",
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
const actions = {
  connection: "portal_connection_update",
  tool: "portal_connection_update",
  environment: "portal_environment_update",
  revoke: "portal_grant_revoke",
} as const;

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
  const startWithReads = input.action === "connection" && input.enabled;
  if (startWithReads && !allowed.startWithReads) return null;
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
