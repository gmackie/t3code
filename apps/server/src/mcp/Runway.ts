import * as NodeUtil from "node:util";
import {
  GmackoReleaseInput,
  type GmackoReleaseResult,
  GmackoReleaseUnknown,
  GmackoReleaseView,
  gmackoReleaseTools,
  McpOAuthError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { McpClientPoolFailure, McpPoolCallToolResult, McpPoolTool } from "./McpClientPool.ts";
import type { McpThreadCaller } from "./McpInvocationContext.ts";

type Tool = GmackoReleaseInput["tool"];
type Source = { endpoint: string } | { grantVersion: string };

// Only the independently qualified installation may supply this service. A catalog,
// a saved URL or a T3 permission alone cannot establish the caller's Runway authority.
export class Registration extends Context.Service<
  Registration,
  {
    readonly authorize: (
      source: Source,
      caller: McpThreadCaller | undefined,
      tool: Tool,
    ) => Effect.Effect<boolean>;
  }
>()("t3/mcp/Runway/Registration") {}

const unavailable = () =>
  new McpOAuthError({
    server: "gmacko",
    detail:
      "Relay release unavailable. Check the original operation status before taking any action.",
  });
const catalogSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      connection: Schema.Literal("runway"),
      name: Schema.Literals([
        "relay_release_plan",
        "relay_release_status",
        "relay_release_request",
        "relay_release_reconcile",
        "relay_rollback_request",
      ]),
      effect: Schema.Literals(["read", "write", "destructive"]),
    }),
  ).check(Schema.isMaxLength(5)),
  total: Schema.Int,
});
// Runway's contract is closed: a field it does not define fails the call instead of being dropped.
const closed = { onExcessProperty: "error" } as const;
const decodeCatalog = Schema.decodeUnknownOption(catalogSchema, closed);
const decodeView = Schema.decodeUnknownOption(GmackoReleaseView, closed);
const decodeUnknown = Schema.decodeUnknownOption(GmackoReleaseUnknown, closed);
const decodeCall = Schema.decodeUnknownOption(GmackoReleaseInput, closed);

function matches(input: GmackoReleaseInput, view: GmackoReleaseView) {
  switch (input.tool) {
    case "relay_release_plan":
      return view.mergeSha === input.arguments.mergeSha && view.leg !== "rollback";
    case "relay_release_request":
      return view.planDigest === input.arguments.planDigest && view.leg === input.arguments.leg;
    case "relay_rollback_request":
      return view.leg === "rollback";
    case "relay_release_reconcile":
    case "relay_release_status":
      return view.operationId === input.arguments.operationId;
  }
}

export const invoke = Effect.fn("Runway.invoke")(function* (
  registration: Registration["Service"],
  source: Source,
  caller: McpThreadCaller | undefined,
  value: unknown,
  catalog: {
    readonly tools: ReadonlyArray<McpPoolTool>;
    readonly call: (
      name: string,
      args: Record<string, unknown>,
    ) => Effect.Effect<McpPoolCallToolResult | undefined, McpClientPoolFailure>;
  },
  current: Effect.Effect<boolean>,
): Effect.fn.Return<GmackoReleaseResult, McpOAuthError> {
  const input = Option.getOrUndefined(decodeCall(value));
  if (!input) return yield* unavailable();
  const { connection, tool } = input;
  const { effect, properties } = gmackoReleaseTools[tool];
  const checked = Effect.fn("Runway.checked")(function* (
    name: string,
    args: Record<string, unknown>,
  ) {
    if (
      !catalog.tools.some((t) => t.name === name) ||
      !(yield* current) ||
      !(yield* registration.authorize(source, caller, tool))
    )
      return yield* unavailable();
    const result = yield* catalog.call(name, args).pipe(Effect.mapError(unavailable));
    if (!result || !(yield* current) || !(yield* registration.authorize(source, caller, tool))) {
      return yield* unavailable();
    }
    return result;
  });
  const search = yield* checked("portal_search_tools", { query: "runway." });
  const list = Option.getOrUndefined(decodeCatalog(search.structuredContent));
  if (
    search.isError ||
    !list ||
    list.total !== list.items.length ||
    new Set(list.items.map((t) => t.name)).size !== list.total ||
    list.items.some((t) => t.effect !== gmackoReleaseTools[t.name].effect) ||
    !list.items.some((t) => t.name === tool)
  )
    return yield* unavailable();
  const description = yield* checked("portal_describe", { connection, tool });
  if (
    description.isError ||
    !NodeUtil.isDeepStrictEqual(description.structuredContent, {
      connection,
      tool,
      effect,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties,
        required: Object.keys(properties),
      },
    })
  )
    return yield* unavailable();

  const result = yield* checked("portal_call", input);
  if (result.isError) {
    const lost = Option.getOrUndefined(decodeUnknown(result.structuredContent));
    if (
      !lost ||
      effect === "read" ||
      (input.tool === "relay_release_reconcile" &&
        lost.operationId !== input.arguments.operationId) ||
      (input.tool === "relay_release_request" &&
        !lost.operationId.endsWith(`:${input.arguments.leg}:1`)) ||
      (input.tool === "relay_rollback_request" && !lost.operationId.endsWith(":rollback:1"))
    ) {
      return yield* unavailable();
    }
    return { release: lost, canRequest: false };
  }
  const release = Option.getOrUndefined(decodeView(result.structuredContent));
  if (
    !release ||
    !matches(input, release) ||
    release.observedAt > (yield* Clock.currentTimeMillis)
  ) {
    return yield* unavailable();
  }
  const canRequest =
    input.tool === "relay_release_plan" &&
    release.decision === "none" &&
    release.execution === "planned" &&
    release.delivery === "pending" &&
    list.items.some((t) => t.name === "relay_release_request") &&
    (yield* registration.authorize(source, caller, "relay_release_request"));
  return { release, canRequest };
});
