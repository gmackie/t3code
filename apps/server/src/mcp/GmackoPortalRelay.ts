import {
  type GmackoPortalConnection,
  type GmackoPortalConnectionChange,
  type GmackoPortalStatus,
  type GmackoPortalToolChange,
} from "@t3tools/contracts/agentTools";
import type { RelayPortalMachineRequest } from "@t3tools/contracts/relay";
import { portalMachineTools } from "@t3tools/shared/gmackoPortalAdmin";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CLOUD_LINK_REVOKED, CLOUD_LINKED_USER_ID, readRelayConnection } from "../cloud/config.ts";
import * as ManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { makeRelayEnvironmentClient } from "../relay/relayEnvironmentClient.ts";
import type { McpPoolCallToolResult, McpPoolTool } from "./McpClientPool.ts";

interface RelayCatalog {
  readonly grantVersion: string;
  readonly tools: ReadonlyArray<McpPoolTool>;
  readonly call: (
    name: string,
    args: Record<string, unknown>,
  ) => Effect.Effect<McpPoolCallToolResult | undefined>;
}

export interface PortalToolState {
  readonly connections: ReadonlyArray<GmackoPortalConnection>;
  readonly canManageTools: boolean;
  readonly gatekeeper?: NonNullable<GmackoPortalStatus["gatekeeper"]>;
}

export interface RelayPortalTools extends PortalToolState {
  /** Bound to the grant these connections came from. Undefined when T3 could not confirm it. */
  readonly setTool: (change: GmackoPortalToolChange) => Effect.Effect<PortalToolState | undefined>;
  readonly setConnection: (
    change: GmackoPortalConnectionChange,
  ) => Effect.Effect<PortalToolState | undefined>;
}

const toolState = ({ connections, canManageTools, gatekeeper }: PortalToolState) => ({
  connections,
  canManageTools,
  ...(gatekeeper ? { gatekeeper } : {}),
});

export class GmackoPortalRelay extends Context.Service<
  GmackoPortalRelay,
  {
    readonly list: Effect.Effect<RelayCatalog | undefined>;
    readonly tools: Effect.Effect<RelayPortalTools | undefined>;
  }
>()("t3/mcp/GmackoPortalRelay") {}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const runtime = yield* ManagedEndpointRuntime.CloudManagedEndpointRuntime;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const httpClient = yield* HttpClient.HttpClient;

  // Snapshot the link under the same lock as unlink. Never hold it while calling the relay.
  const readLink = runtime.withLinkStateLock(
    Effect.gen(function* () {
      const user = yield* secrets.get(CLOUD_LINKED_USER_ID);
      if (Option.isNone(user) || Option.isSome(yield* secrets.get(CLOUD_LINK_REVOKED))) return;
      const cloudUserId = new TextDecoder().decode(user.value);
      const connection = yield* readRelayConnection.pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
      );
      const url = connection && normalizeSecureRelayUrl(connection.url);
      if (!cloudUserId || !connection || !url) return;
      return { url, environmentCredential: connection.environmentCredential, cloudUserId };
    }),
  );

  const session = Effect.gen(function* () {
    const link = yield* readLink;
    if (!link) return;
    const { cloudUserId } = link;
    const client = yield* makeRelayEnvironmentClient(link).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    const send = (
      payload: RelayPortalMachineRequest,
      timeout: "5 seconds" | "15 seconds" | "40 seconds",
    ) =>
      client.server
        .gmackoPortal({ params: { environmentId }, payload })
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.timeout(timeout),
        );
    const stillLinked = readLink.pipe(
      Effect.map(
        (current) =>
          current?.cloudUserId === cloudUserId &&
          current.url === link.url &&
          current.environmentCredential === link.environmentCredential,
      ),
    );
    return { cloudUserId, send, stillLinked };
  });

  const list = Effect.gen(function* () {
    const relay = yield* session;
    if (!relay) return;
    const catalog = yield* relay.send(
      { cloudUserId: relay.cloudUserId, action: "list" },
      "5 seconds",
    );
    if (!("tools" in catalog) || !(yield* relay.stillLinked)) return;
    const tools = catalog.tools.filter(({ name }) => portalMachineTools.has(name));
    const call = Effect.fn("GmackoPortalRelay.call")(
      function* (name: string, args: Record<string, unknown>) {
        if (!tools.some((tool) => tool.name === name) || !(yield* relay.stillLinked)) return;
        const response = yield* relay.send(
          {
            cloudUserId: relay.cloudUserId,
            action: "call",
            version: catalog.version,
            name,
            arguments: args,
          },
          "40 seconds",
        );
        if (
          "result" in response &&
          response.version === catalog.version &&
          (yield* relay.stillLinked)
        )
          return response.result;
      },
      Effect.orElseSucceed(() => undefined),
    );
    return { tools, call, grantVersion: catalog.version };
  }).pipe(Effect.orElseSucceed(() => undefined));

  const tools = Effect.gen(function* () {
    const relay = yield* session;
    if (!relay) return;
    const status = yield* relay.send(
      { cloudUserId: relay.cloudUserId, action: "status" },
      "15 seconds",
    );
    if (!("connections" in status) || !(yield* relay.stillLinked)) return;
    const change = Effect.fn("GmackoPortalRelay.change")(
      function* (
        request:
          | ({ readonly action: "tool" } & GmackoPortalToolChange)
          | ({ readonly action: "connection" } & GmackoPortalConnectionChange),
      ) {
        if (!(yield* relay.stillLinked)) return;
        const response = yield* relay.send(
          { ...request, cloudUserId: relay.cloudUserId, version: status.version },
          "40 seconds",
        );
        if ("connections" in response && response.version === status.version) {
          return toolState(response);
        }
      },
      Effect.orElseSucceed(() => undefined),
    );
    return {
      ...toolState(status),
      setTool: (tool: GmackoPortalToolChange) => change({ action: "tool", ...tool }),
      setConnection: (connection: GmackoPortalConnectionChange) =>
        change({ action: "connection", ...connection }),
    };
  }).pipe(Effect.orElseSucceed(() => undefined));

  return GmackoPortalRelay.of({ list, tools });
});

export const layer = Layer.effect(GmackoPortalRelay, make);
