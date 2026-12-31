import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { McpOAuthError } from "@t3tools/contracts/agentTools";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";

import * as McpRemoteAuth from "./McpRemoteAuth.ts";
import * as McpRemoteAuthHttp from "./mcpRemoteAuthHttp.ts";

it("accepts the browser callback and refuses raw provider forwarding", async () => {
  const layer = McpRemoteAuthHttp.layerCallbackRoute.pipe(
    Layer.provide(
      Layer.mock(McpRemoteAuth.McpRemoteAuth)({
        complete: (query) =>
          query.get("state") === "pending" && query.get("code") === "good-code"
            ? Effect.succeed("linear")
            : Effect.fail(new McpOAuthError({ server: "linear", detail: "Sign in again." })),
      }),
    ),
    Layer.provide(NodeServices.layer),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(layer, { disableLogger: true });
  const origin = "http://127.0.0.1:3773";
  try {
    const response = await handler(
      new Request(origin + "/mcp/servers/linear", {
        method: "POST",
        headers: { authorization: "Bearer session-token", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(response.status).toBe(404);
    const callback = origin + McpRemoteAuth.MCP_OAUTH_CALLBACK_PATH;
    const success = await handler(new Request(callback + "?state=pending&code=good-code"));
    expect(success.status).toBe(200);
    expect(success.headers.get("cache-control")).toBe("no-store");
    expect(await success.text()).toContain("Signed in to linear");
    expect((await handler(new Request(callback + "?state=expired"))).status).toBe(400);
  } finally {
    await dispose();
  }
});
