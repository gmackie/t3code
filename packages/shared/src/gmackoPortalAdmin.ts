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
      ...(input.action === "tool" && input.enabled && input.digest ? { digest: input.digest } : {}),
      ...(startWithReads ? { startWithReads: true } : {}),
      ...(startWithReads && input.digests ? { digests: input.digests } : {}),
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
  const added = new Set(connection.newTools);
  const changed = new Set(connection.changedTools);
  const eligible = connection.eligibleTools && new Set(connection.eligibleTools);
  const canChange =
    canManageTools === true && connection.enabled && connection.pausedTools !== undefined;
  const tools = connection.tools.map((name) => {
    const isPaused = paused.has(name);
    // A paused tool keeps this, so resuming it can warn that it changed.
    const review = changed.has(name) ? "changed" : added.has(name) ? "new" : undefined;
    const off = isPaused || review !== undefined;
    const digest = portalEntryValue(connection.digests, name);
    const availability = !connection.enabled
      ? "disabled"
      : isPaused
        ? "paused"
        : (review ??
          (gatekeeper?.reviewRequired ||
          gatekeeper?.connected === false ||
          (eligible && !eligible.has(name))
            ? "restricted"
            : !eligible && gatekeeper
              ? "unknown"
              : "available"));
    return {
      name,
      availability,
      effect: portalEntryValue(connection.effects, name),
      // Only the explicit pause list authorizes a pause/resume control, even on older servers.
      enabled: canChange && (!off || canEnableTool(connection.id, name)) ? !off : null,
      ...(review ? { review } : {}),
      ...(digest ? { digest } : {}),
    } as const;
  });
  const waiting = tools.filter((tool) => isWaitingForReview(tool.availability));
  return [...waiting, ...tools.filter((tool) => !isWaitingForReview(tool.availability))];
}

function isWaitingForReview(availability: string) {
  return availability === "new" || availability === "changed";
}

function portalEntryValue<A>(record: Readonly<Record<string, A>> | undefined, name: string) {
  return record && Object.hasOwn(record, name) ? record[name] : undefined;
}

/** The reads on screen, which are all that turning a connection on may enable. */
export function portalReadDigests(connection: GmackoPortalConnection) {
  const paused = new Set(connection.pausedTools);
  const { digests } = connection;
  if (!digests) return undefined;
  return Object.fromEntries(
    connection.tools.flatMap((name) => {
      const digest = portalEntryValue(digests, name);
      return digest && !paused.has(name) && portalEntryValue(connection.effects, name) === "read"
        ? [[name, digest] as const]
        : [];
    }),
  );
}
