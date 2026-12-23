import {
  type GmackoPortalConnectionChange,
  type GmackoPortalInput,
  type GmackoReleaseInput,
  type GmackoReleaseResult,
  type GmackoPortalStatus,
  type GmackoPortalToolChange,
  McpOAuthError,
  McpServerTransport,
} from "@t3tools/contracts";
import {
  allowsSharedGmackoPortal,
  GMACKO_SERVER,
  gmackoPortalConnection,
} from "@t3tools/shared/gmackoPortal";
import {
  decodePortalStatus,
  portalCapabilities,
  portalUpdate,
} from "@t3tools/shared/gmackoPortalAdmin";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Settings from "../serverSettings.ts";
import * as GmackoPortalRelay from "./GmackoPortalRelay.ts";
import type { PortalToolState } from "./GmackoPortalRelay.ts";
import * as McpClientPool from "./McpClientPool.ts";
import * as Runway from "./Runway.ts";

/** One read of the portal agents manage, with changes bound to the same portal and grant. */
export interface PortalTools extends PortalToolState {
  readonly shared: boolean;
  readonly setTool: (
    change: GmackoPortalToolChange,
  ) => Effect.Effect<PortalToolState, McpOAuthError>;
  /** Turning a connection on turns on every reviewed tool the person has not paused. */
  readonly setConnection: (
    change: GmackoPortalConnectionChange,
  ) => Effect.Effect<PortalToolState, McpOAuthError>;
}

export class GmackoPortalAdmin extends Context.Service<
  GmackoPortalAdmin,
  {
    readonly release: (
      input: GmackoReleaseInput,
    ) => Effect.Effect<GmackoReleaseResult, McpOAuthError>;
    readonly manage: (input: GmackoPortalInput) => Effect.Effect<GmackoPortalStatus, McpOAuthError>;
    /** The environment's own portal, or else the account's shared portal through the relay. */
    readonly tools: Effect.Effect<PortalTools, McpOAuthError>;
  }
>()("t3/mcp/GmackoPortalAdmin") {}

const failure = (detail: string) => new McpOAuthError({ server: GMACKO_SERVER, detail });
const unavailable = () =>
  failure("Refresh the portal and check your permissions before trying again.");
const unconfirmed = () =>
  failure("T3 could not confirm the portal change. List the portal tools before retrying.");
const sameTransport = Schema.toEquivalence(McpServerTransport);
const toolState = ({
  connections,
  canManageTools,
  gatekeeper,
}: GmackoPortalStatus): PortalToolState => ({
  connections,
  canManageTools: canManageTools ?? false,
  ...(gatekeeper ? { gatekeeper } : {}),
});

const make = Effect.gen(function* () {
  const settings = yield* Settings.ServerSettingsService;
  const pool = yield* McpClientPool.McpClientPool;
  const relay = Option.getOrUndefined(
    yield* Effect.serviceOption(GmackoPortalRelay.GmackoPortalRelay),
  );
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
        if (
          input.action === "connection" &&
          input.enabled &&
          !input.allTools &&
          allowed.connection
        ) {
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

  const tools = Effect.gen(function* () {
    const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
    const config = current.mcpServers[GMACKO_SERVER];
    // A saved machine portal takes precedence even when it is turned off, as it does for calls.
    if (config !== undefined) {
      const portal = gmackoPortalConnection(config);
      if (!portal?.enabled) {
        return yield* failure(
          "Turn on this environment's gmacko portal in Settings → Tools → MCP servers first.",
        );
      }
      const endpoint = portal.origin + "/mcp";
      const status = yield* manage({ endpoint, action: "status" });
      return {
        ...toolState(status),
        shared: false,
        setTool: (change: GmackoPortalToolChange) =>
          manage({ endpoint, action: "tool", ...change }).pipe(Effect.map(toolState)),
        setConnection: (change: GmackoPortalConnectionChange) =>
          manage({ endpoint, action: "connection", ...change, allTools: true }).pipe(
            Effect.map(toolState),
          ),
      } satisfies PortalTools;
    }
    if (!relay || !allowsSharedGmackoPortal(current, settings.managedPolicy)) {
      return yield* failure("This environment has no Gmacko Portal.");
    }
    const shared = yield* relay.tools;
    if (!shared) {
      return yield* failure(
        "T3 could not read the shared portal. Check the shared portal sign-in on mobile under Settings → Agents → Gmacko Portal MCP and that this machine is linked.",
      );
    }
    const confirmed = (result: Effect.Effect<PortalToolState | undefined>) =>
      result.pipe(
        Effect.filterOrFail((state): state is PortalToolState => state !== undefined, unconfirmed),
      );
    return {
      ...shared,
      shared: true,
      setTool: (change: GmackoPortalToolChange) => shared.setTool(change).pipe(confirmed),
      setConnection: (change: GmackoPortalConnectionChange) =>
        shared.setConnection(change).pipe(confirmed),
    } satisfies PortalTools;
  }).pipe(Effect.withSpan("GmackoPortalAdmin.tools"));

  const registration = Option.getOrUndefined(yield* Effect.serviceOption(Runway.Registration));
  const release = Effect.fn("GmackoPortalAdmin.release")(function* (input: GmackoReleaseInput) {
    if (!registration) return yield* unavailable();
    const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
    const config = current.mcpServers[GMACKO_SERVER];
    if (config !== undefined) {
      const portal = gmackoPortalConnection(config);
      if (!portal?.enabled) return yield* unavailable();
      const endpoint = portal.origin + "/mcp";
      const server = { name: GMACKO_SERVER, transport: config.transport };
      const catalog = {
        tools: yield* pool.listTools(server).pipe(Effect.mapError(unavailable)),
        call: (name: string, args: Record<string, unknown>) =>
          pool.callTool(server, { name, arguments: args }),
      };
      return yield* Runway.invoke(
        registration,
        { endpoint },
        undefined,
        input,
        catalog,
        resolve(endpoint).pipe(
          Effect.map((live) => sameTransport(live.server.transport, server.transport)),
          Effect.orElseSucceed(() => false),
        ),
      );
    }
    if (!relay || !allowsSharedGmackoPortal(current, settings.managedPolicy))
      return yield* unavailable();
    const catalog = yield* relay.list;
    if (!catalog) return yield* unavailable();
    return yield* Runway.invoke(
      registration,
      { grantVersion: catalog.grantVersion },
      undefined,
      input,
      catalog,
      settings.getSettings.pipe(
        Effect.map(
          (live) =>
            live.mcpServers[GMACKO_SERVER] === undefined &&
            allowsSharedGmackoPortal(live, settings.managedPolicy),
        ),
        Effect.orElseSucceed(() => false),
      ),
    );
  });
  return GmackoPortalAdmin.of({ manage, tools, release });
});

export const layer = Layer.effect(GmackoPortalAdmin, make);
