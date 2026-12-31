import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as McpPortal from "../../McpPortal.ts";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";
import { ToolSearchToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(ToolSearchToolkit, {
  tool_search: McpToolAccess.readsAsCaller(({ query }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext.pipe(
        Effect.flatMap((current) =>
          McpInvocationContext.requireThreadScope(current, "tool_search"),
        ),
      );
      const exposure = yield* McpToolExposure.McpToolExposure;
      const portal = yield* Effect.serviceOption(McpPortal.McpPortal);
      const builtin = yield* exposure.search(scope.thread.providerSessionId, query, {
        mode: "deferred-proxy",
      });
      if (Option.isNone(portal) || builtin.tools.some((tool) => tool.name === query.trim())) {
        return builtin;
      }
      const { tools, unavailableServers } = yield* portal.value.discover(scope, query);
      return {
        ...(tools.length
          ? yield* exposure.search(scope.thread.providerSessionId, query, {
              mode: "deferred-proxy",
              connected: tools,
            })
          : builtin),
        ...(unavailableServers.length > 0 ? { unavailableServers } : {}),
      };
    }),
  ),
});
