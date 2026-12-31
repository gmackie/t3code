import type { GmackoPortalInput } from "@t3tools/contracts/agentTools";
import {
  RelayApi,
  RelayPortalTool,
  RelayPortalToolResult,
  type RelayEnvironmentPrincipal,
  type RelayPortalMachineRequest,
  type RelayPortalRequest,
  type RelayPortalScheme,
} from "@t3tools/contracts/relay";
import {
  decodePortalStatus,
  portalCapabilities,
  portalMachineTools,
  portalUpdate,
} from "@t3tools/shared/gmackoPortalAdmin";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";

import { EnvironmentLinks } from "../environments/EnvironmentLinks.ts";
import { PortalGrant, PortalGrantError, scopes } from "../portal/PortalGrant.ts";

const unavailable = () => new PortalGrantError({ reason: "unavailable" });
const denied = () => new PortalGrantError({ reason: "denied" });
const response = <S extends Schema.Top>(result: S) =>
  Schema.decodeUnknownEffect(
    Schema.Struct({
      jsonrpc: Schema.Literal("2.0"),
      id: Schema.Literal(1),
      result,
    }),
  );
const decodeTools = response(
  Schema.Struct({
    tools: Schema.Array(RelayPortalTool).check(Schema.isMaxLength(128)),
  }),
);
const decodeCall = response(RelayPortalToolResult);

// The portal is stateless. Only these two MCP operations can cross the relay.
function portalClient(grant: PortalGrant["Service"], userId: string, version: string) {
  return {
    list: grant.request(userId, { jsonrpc: "2.0", id: 1, method: "tools/list" }, version).pipe(
      Effect.flatMap(({ grantId, data }) =>
        decodeTools(data).pipe(Effect.map(({ result }) => ({ grantId, tools: result.tools }))),
      ),
      Effect.catchTags({ SchemaError: unavailable }),
    ),
    call: (params: { name: string; arguments: Record<string, unknown> }) =>
      grant.request(userId, { jsonrpc: "2.0", id: 1, method: "tools/call", params }, version).pipe(
        Effect.flatMap(({ data }) => decodeCall(data)),
        Effect.map(({ result }) => result),
        Effect.catchTags({ SchemaError: unavailable }),
      ),
  };
}

export const accountPortal = Effect.fn("relay.portal.account")(function* (
  grant: PortalGrant["Service"],
  userId: string,
  request: RelayPortalRequest,
) {
  switch (request.action) {
    case "begin":
      return { version: null, ...(yield* grant.begin(userId, request.scheme)) };
    case "finish":
      yield* grant.finish(userId, request.receipt);
      return { version: yield* grant.status(userId) };
    case "disconnect":
      yield* grant.disconnect(userId, request.version);
      return { version: null };
    case "status": {
      const version = yield* grant.status(userId);
      if (!version) return { version: null };
      // Another client can revoke access at the portal independently of Nathan.
      // Preserve the disconnect action even if the portal is unreachable.
      const access = yield* portalClient(grant, userId, version).list.pipe(
        Effect.match({
          onSuccess: ({ tools }) => (tools.length ? ("active" as const) : ("restricted" as const)),
          onFailure: ({ reason }) =>
            reason === "unavailable" ? ("unknown" as const) : ("restricted" as const),
        }),
      );
      return { version: access === "active" ? version : yield* grant.status(userId), access };
    }
    case "manage":
      return {
        version: request.version,
        portal: yield* managePortal(grant, userId, request.version, request.input),
      };
  }
});

const managePortal = Effect.fn("relay.portal.manage")(function* (
  grant: PortalGrant["Service"],
  userId: string,
  version: string,
  input: GmackoPortalInput,
) {
  const { endpoint } = grant;
  if (!endpoint || input.endpoint !== endpoint) return yield* denied();
  const portal = portalClient(grant, userId, version);
  // Nathan filters tools/list by the current grant, including any reduced consent.
  const { tools, grantId } = yield* portal.list;
  const allowed = portalCapabilities(scopes, tools);
  // Revoking this grant inside MCP would strand the refresh token and prevent readback.
  // It has its own version-checked disconnect action that revokes it at Nathan as well.
  if (input.action === "revoke" && input.id === grantId) return yield* denied();
  if (!allowed) return yield* denied();
  if (input.action !== "status") {
    const update = portalUpdate(input, allowed);
    if (!update) return yield* denied();
    if ((yield* portal.call(update)).isError) return yield* unavailable();
  }
  const result = yield* portal.call({ name: "portal_status", arguments: {} });
  const status = !result.isError && decodePortalStatus(endpoint, result.structuredContent, allowed);
  if (!status) return yield* unavailable();
  return { ...status, grants: status.grants.filter(({ id }) => id !== grantId) };
});

function machineChange(
  endpoint: string,
  request: Exclude<RelayPortalMachineRequest, { action: "list" | "call" }>,
): GmackoPortalInput {
  switch (request.action) {
    case "status":
      return { endpoint, action: "status" };
    case "tool":
      return {
        endpoint,
        action: "tool",
        id: request.id,
        tool: request.tool,
        enabled: request.enabled,
        ...(request.digest ? { digest: request.digest } : {}),
      };
    case "connection":
      return {
        endpoint,
        action: "connection",
        id: request.id,
        enabled: request.enabled,
        allTools: true,
      };
  }
}

export const machinePortal = Effect.fn("relay.portal.machine")(function* (
  grant: PortalGrant["Service"],
  links: Pick<EnvironmentLinks["Service"], "getForUser">,
  principal: RelayEnvironmentPrincipal["Service"],
  environmentId: string,
  request: RelayPortalMachineRequest,
) {
  const userId = request.cloudUserId;
  if (principal.environmentId !== environmentId) return yield* new HttpApiError.Unauthorized({});
  const link = yield* links.getForUser({ userId, environmentId });
  if (!link || link.environmentPublicKey !== principal.environmentPublicKey)
    return yield* new HttpApiError.Unauthorized({});
  if (request.action === "list") {
    const version = yield* grant.status(userId);
    if (!version) return { version: null };
    const { tools } = yield* portalClient(grant, userId, version).list;
    return { version, tools: tools.filter((tool) => portalMachineTools.has(tool.name)) };
  }
  // The machine's T3 server asks its person before turning a tool or connection on. See
  // 06_t3-connect.md.
  if (request.action !== "call") {
    const version = request.action === "status" ? yield* grant.status(userId) : request.version;
    if (!version) return { version: null };
    if (!grant.endpoint) return yield* denied();
    const { connections, canManageTools, gatekeeper } = yield* managePortal(
      grant,
      userId,
      version,
      machineChange(grant.endpoint, request),
    );
    return {
      version,
      connections,
      canManageTools: canManageTools ?? false,
      ...(gatekeeper ? { gatekeeper } : {}),
    };
  }
  if (!portalMachineTools.has(request.name)) return yield* denied();
  const result = yield* portalClient(grant, userId, request.version).call({
    name: request.name,
    arguments: request.arguments,
  });
  return { version: request.version, result };
});

const callbackHeaders = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

// WebKit applies the consent form's form-action policy across redirects. End the
// form navigation on HTTPS before handing the one-use receipt to the native app.
function portalReturnPage(scheme: typeof RelayPortalScheme.Type, receipt: string) {
  const nonce = Base64Url.encode(crypto.getRandomValues(new Uint8Array(18)));
  const href = `${scheme}://callback?receipt=${encodeURIComponent(receipt)}`;
  return HttpServerResponse.text(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Return to T3 Code</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; font: 16px/1.5 system-ui, sans-serif; }
  body { margin: 0; min-height: 100svh; display: grid; place-items: center; }
  main { max-width: 22rem; padding: 2rem; text-align: center; }
  h1 { font-size: 1.5rem; letter-spacing: -.03em; margin: 0; }
  p { margin: .5rem 0 1.5rem; color: light-dark(#52525b, #a1a1aa); }
  a { display: inline-block; padding: .75rem 1.25rem; border-radius: .75rem;
      font-weight: 600; color: Canvas; background: CanvasText; text-decoration: none; }
</style>
</head>
<body>
<main>
<h1>Finish signing in</h1>
<p>If T3 Code doesn’t open automatically, use the link below to finish connecting your portal.</p>
<a id="return" href="${href}">Return to T3 Code</a>
</main>
<script nonce="${nonce}">
  history.replaceState(null, "", location.pathname);
  location.replace(document.getElementById("return").getAttribute("href"));
</script>
</body>
</html>`,
    {
      contentType: "text/html; charset=utf-8",
      headers: {
        ...callbackHeaders,
        "content-security-policy": `default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'`,
      },
    },
  );
}

export const layerPortalApi = HttpApiBuilder.group(
  RelayApi,
  "portalCallback",
  Effect.fnUntraced(function* (handlers) {
    const grant = yield* PortalGrant;
    return handlers.handleRaw("complete", ({ request }) => {
      const query = new URL(request.url, "https://relay.local").searchParams;
      const failure = HttpServerResponse.text("Return to T3 Code and try signing in again.", {
        status: 400,
        headers: callbackHeaders,
      });
      if (
        query.has("error") ||
        ["code", "state", "iss"].some((key) => query.getAll(key).length !== 1)
      )
        return Effect.succeed(failure);
      return grant
        .callback({
          state: query.get("state")!,
          code: query.get("code")!,
          iss: query.get("iss")!,
        })
        .pipe(
          Effect.match({
            onFailure: () => failure,
            onSuccess: ({ scheme, receipt }) => portalReturnPage(scheme, receipt),
          }),
        );
    });
  }),
);
