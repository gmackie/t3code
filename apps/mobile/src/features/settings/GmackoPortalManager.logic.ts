import type { GmackoPortalStatus } from "@t3tools/contracts";

type Connection = GmackoPortalStatus["connections"][number];

/** A policy restriction can hide a tool even though the account owner has not paused it. */
export function portalTools(
  { canManageTools, gatekeeper }: Pick<GmackoPortalStatus, "canManageTools" | "gatekeeper">,
  connection: Connection,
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
      enabled: canChange ? !isPaused : null,
    } as const;
  });
}
