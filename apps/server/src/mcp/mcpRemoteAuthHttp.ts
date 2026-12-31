import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { renderMcpClientCallbackPage } from "../auth/mcpOAuthHtml.ts";
import * as McpRemoteAuth from "./McpRemoteAuth.ts";

const PAGE_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  "referrer-policy": "no-referrer",
};

// Routes take their services when built so the layer, not each request, requires them.
export const layerCallbackRoute = Layer.unwrap(
  Effect.gen(function* () {
    const remoteAuth = yield* McpRemoteAuth.McpRemoteAuth;
    return HttpRouter.add(
      "GET",
      McpRemoteAuth.MCP_OAUTH_CALLBACK_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = HttpServerRequest.toURL(request);
        const query = Option.isSome(url) ? url.value.searchParams : new URLSearchParams();
        return yield* remoteAuth.complete(query).pipe(
          Effect.map((server) =>
            HttpServerResponse.text(
              renderMcpClientCallbackPage(
                `Signed in to ${server}`,
                `Agents in this environment can now use ${server}.`,
              ),
              { contentType: "text/html; charset=utf-8", headers: PAGE_HEADERS },
            ),
          ),
          Effect.catch((error) =>
            Effect.succeed(
              HttpServerResponse.text(renderMcpClientCallbackPage("Sign-in failed", error.detail), {
                status: 400,
                contentType: "text/html; charset=utf-8",
                headers: PAGE_HEADERS,
              }),
            ),
          ),
        );
      }),
    );
  }),
);
