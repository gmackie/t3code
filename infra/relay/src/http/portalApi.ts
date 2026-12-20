import {
  RelayApi,
  RelayPortalTool,
  RelayPortalToolResult,
  type RelayEnvironmentPrincipal,
  type RelayPortalMachineRequest,
  type RelayPortalRequest,
} from "@t3tools/contracts/relay";
import {
  decodePortalStatus,
  portalCapabilities,
  portalMachineTools,
  portalUpdate,
} from "@t3tools/shared/gmackoPortalAdmin";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";

import { EnvironmentLinks } from "../environments/EnvironmentLinks.ts";
import {
  PortalGrant,
  PortalGrantError,
  resource as endpoint,
  scopes,
} from "../portal/PortalGrant.ts";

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
    case "manage": {
      const { version, input } = request;
      if (input.endpoint !== endpoint) return yield* denied();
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
      const status =
        !result.isError && decodePortalStatus(endpoint, result.structuredContent, allowed);
      if (!status) return yield* unavailable();
      return {
        version,
        portal: { ...status, grants: status.grants.filter(({ id }) => id !== grantId) },
      };
    }
  }
});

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
  if (!portalMachineTools.has(request.name)) return yield* denied();
  const result = yield* portalClient(grant, userId, request.version).call({
    name: request.name,
    arguments: request.arguments,
  });
  return { version: request.version, result };
});

export const layerPortalApi = HttpApiBuilder.group(
  RelayApi,
  "portalCallback",
  Effect.fnUntraced(function* (handlers) {
    const grant = yield* PortalGrant;
    return handlers.handleRaw("complete", ({ request }) => {
      const query = new URL(request.url, "https://relay.local").searchParams;
      const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
      const failure = HttpServerResponse.text("Return to T3 Code and try signing in again.", {
        status: 400,
        headers,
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
            onSuccess: ({ scheme, receipt }) =>
              HttpServerResponse.redirect(
                `${scheme}://callback?receipt=${encodeURIComponent(receipt)}`,
                { headers },
              ),
          }),
        );
    });
  }),
);
