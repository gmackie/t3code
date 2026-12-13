import {
  type GmackoPortalInput,
  GmackoPortalStatus,
  McpOAuthError,
  McpServerTransport,
} from "@t3tools/contracts";
import { GMACKO_SERVER, gmackoPortalConnection } from "@t3tools/shared/gmackoPortal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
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
const decodeStatus = Schema.decodeUnknownEffect(GmackoPortalStatus);
const supportsReadStart = Schema.is(
  Schema.Struct({
    properties: Schema.Struct({
      startWithReads: Schema.Struct({ type: Schema.Literal("boolean") }),
    }),
  }),
);
const actions = {
  connection: "portal_connection_update",
  environment: "portal_environment_update",
  revoke: "portal_grant_revoke",
} as const;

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
    const names = new Set(tools.map((tool) => tool.name));
    if (!names.has("portal_status")) return yield* unavailable();
    const allowed = {
      connection: scopes.includes("portal:manage") && names.has(actions.connection),
      environment: scopes.includes("fleet:manage") && names.has(actions.environment),
      revoke: scopes.includes("portal:manage") && names.has(actions.revoke),
    };
    if (input.action !== "status") {
      if (!allowed[input.action]) return yield* unavailable();
      const startWithReads = input.action === "connection" && input.enabled;
      if (
        startWithReads &&
        !supportsReadStart(tools.find((tool) => tool.name === actions.connection)?.inputSchema)
      ) {
        return yield* failure(
          "Update the portal to support read-only activation before enabling this connection.",
        );
      }
      const live = yield* resolve(input.endpoint);
      if (!sameTransport(live.server.transport, server.transport)) {
        return yield* unavailable();
      }
      const result = yield* pool
        .callTool(server, {
          name: actions[input.action],
          arguments: {
            id: input.id,
            ...(input.action === "revoke" ? {} : { enabled: input.enabled }),
            ...(startWithReads ? { startWithReads: true } : {}),
          },
        })
        .pipe(Effect.mapError(unavailable));
      if (result.isError) return yield* unavailable();
    }
    const result = yield* pool
      .callTool(server, { name: "portal_status", arguments: {} })
      .pipe(Effect.mapError(unavailable));
    const value = result.structuredContent;
    if (
      result.isError ||
      !Predicate.isObject(value) ||
      !("endpoint" in value) ||
      value.endpoint !== input.endpoint
    )
      return yield* unavailable();
    return yield* decodeStatus({
      ...value,
      canManageConnections: allowed.connection,
      canManageEnvironments: allowed.environment,
      canRevoke: allowed.revoke,
    }).pipe(Effect.mapError(unavailable));
  });
  return GmackoPortalAdmin.of({ manage });
});

export const layer = Layer.effect(GmackoPortalAdmin, make);
