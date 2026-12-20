import {
  type GmackoPortalInput,
  type GmackoPortalStatus,
  McpOAuthError,
  McpServerTransport,
} from "@t3tools/contracts";
import { GMACKO_SERVER, gmackoPortalConnection } from "@t3tools/shared/gmackoPortal";
import {
  decodePortalStatus,
  portalCapabilities,
  portalUpdate,
} from "@t3tools/shared/gmackoPortalAdmin";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Settings from "../serverSettings.ts";
import * as McpClientPool from "./McpClientPool.ts";

export class GmackoPortalAdmin extends Context.Service<
  GmackoPortalAdmin,
  {
    readonly manage: (input: GmackoPortalInput) => Effect.Effect<GmackoPortalStatus, McpOAuthError>;
  }
>()("t3/mcp/GmackoPortalAdmin") {}

const failure = (detail: string) => new McpOAuthError({ server: GMACKO_SERVER, detail });
const unavailable = () =>
  failure("Refresh the portal and check your permissions before trying again.");
const sameTransport = Schema.toEquivalence(McpServerTransport);

const make = Effect.gen(function* () {
  const settings = yield* Settings.ServerSettingsService;
  const pool = yield* McpClientPool.McpClientPool;
  const resolve = Effect.fn("GmackoPortalAdmin.resolve")(function* (endpoint: string) {
    const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
    const config = current.mcpServers[GMACKO_SERVER];
    const portal = gmackoPortalConnection(config);
    if (!config || !portal?.enabled || portal.origin + "/mcp" !== endpoint) {
      return yield* failure("The portal connection changed. Reopen its settings.");
    }
    return { server: { name: GMACKO_SERVER, transport: config.transport }, scopes: portal.scopes };
  });

  const manage = Effect.fn("GmackoPortalAdmin.manage")(function* (input: GmackoPortalInput) {
    const { server, scopes } = yield* resolve(input.endpoint);
    const tools = yield* pool.listTools(server).pipe(Effect.mapError(unavailable));
    const allowed = portalCapabilities(scopes, tools);
    if (!allowed) return yield* unavailable();
    if (input.action !== "status") {
      const update = portalUpdate(input, allowed);
      if (!update) {
        if (input.action === "connection" && input.enabled && allowed.connection) {
          return yield* failure(
            "Update the portal to support read-only activation before enabling this connection.",
          );
        }
        return yield* unavailable();
      }
      const live = yield* resolve(input.endpoint);
      if (!sameTransport(live.server.transport, server.transport)) {
        return yield* unavailable();
      }
      const result = yield* pool.callTool(server, update).pipe(Effect.mapError(unavailable));
      if (result.isError) return yield* unavailable();
    }
    const result = yield* pool
      .callTool(server, { name: "portal_status", arguments: {} })
      .pipe(Effect.mapError(unavailable));
    if (result.isError) return yield* unavailable();
    const status = decodePortalStatus(input.endpoint, result.structuredContent, allowed);
    if (!status) return yield* unavailable();
    return status;
  });
  return GmackoPortalAdmin.of({ manage });
});

export const layer = Layer.effect(GmackoPortalAdmin, make);
