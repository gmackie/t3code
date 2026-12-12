import * as Predicate from "effect/Predicate";

export const ROUTE_NAME = "gmacko.portal_environment_route";
const routes = {
  read: { name: "t3_environment_read", keys: [] },
  launch: { name: "t3_thread_launch", keys: ["projectId", "title", "message", "clientRequestId"] },
  update: { name: "t3_environment_update", keys: ["action", "targetVersion"] },
  toggle: { name: "t3_mcp_server_update", keys: ["name", "enabled", "projectId"] },
  preferences: {
    name: "t3_environment_preferences_update",
    keys: [
      "defaultThreadEnvMode",
      "newWorktreesStartFromOrigin",
      "enableProviderUpdateChecks",
      "backgroundActivity",
      "sourceControlWritingStyle",
    ],
  },
} as const;

export const routeTool = (write: boolean) => ({
  name: ROUTE_NAME,
  description:
    "Route an operation to an approved linked T3 environment. Pass id, operation and input. For launch use projectId, title, message and clientRequestId. For toggle use name and enabled. For update use action and targetVersion. Preferences accepts T3 preference fields. Only id and operation go to the portal. Use tool_call.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string" },
      operation: { type: "string", enum: write ? Object.keys(routes) : ["read"] },
      input: { type: "object" },
    },
    required: ["id", "operation"],
    additionalProperties: false,
  },
});

export function routeRequest(args: Record<string, unknown>) {
  const { id, operation, input = {} } = args;
  if (
    typeof id !== "string" ||
    !id.trim() ||
    typeof operation !== "string" ||
    !Object.hasOwn(routes, operation) ||
    !Predicate.isObject(input) ||
    Object.keys(args).some((key) => !["id", "operation", "input"].includes(key))
  )
    return undefined;
  const route = routes[operation as keyof typeof routes];
  const keys: readonly string[] = route.keys;
  if (Object.keys(input).some((key) => !keys.includes(key))) return undefined;
  if (
    operation === "toggle" &&
    (typeof input.enabled !== "boolean" || typeof input.name !== "string")
  )
    return undefined;
  if (
    operation === "launch" &&
    !["title", "message", "projectId", "clientRequestId"].every(
      (key) => typeof input[key] === "string" && input[key].trim(),
    )
  )
    return undefined;
  const parameters =
    operation === "toggle"
      ? {
          name: input.name,
          server: { enabled: input.enabled },
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        }
      : input;
  return {
    request: { id, operation },
    call: { name: route.name, arguments: { ...parameters, environmentId: id } },
  };
}

// The portal can approve the original target. It can never supply a tool name or arguments.
export function authorizeRoute(
  route: NonNullable<ReturnType<typeof routeRequest>>,
  response: unknown,
) {
  return Predicate.isObject(response) &&
    response.id === route.request.id &&
    response.operation === route.request.operation
    ? route.call
    : undefined;
}
