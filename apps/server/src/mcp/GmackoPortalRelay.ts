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
  readonly tools: ReadonlyArray<McpPoolTool>;
  readonly call: (
    name: string,
    args: Record<string, unknown>,
  ) => Effect.Effect<McpPoolCallToolResult | undefined>;
}

export class GmackoPortalRelay extends Context.Service<
  GmackoPortalRelay,
  { readonly list: Effect.Effect<RelayCatalog | undefined> }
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

  const list = Effect.gen(function* () {
    const link = yield* readLink;
    if (!link) return;
    const { cloudUserId } = link;
    const client = yield* makeRelayEnvironmentClient(link).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    const params = { environmentId };
    const catalog = yield* client.server
      .gmackoPortal({
        params,
        payload: { cloudUserId, action: "list" },
      })
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout("5 seconds"),
      );
    if (!("tools" in catalog)) return;
    const stillLinked = readLink.pipe(
      Effect.map(
        (current) =>
          current?.cloudUserId === cloudUserId &&
          current.url === link.url &&
          current.environmentCredential === link.environmentCredential,
      ),
    );
    if (!(yield* stillLinked)) return;
    const tools = catalog.tools.filter(({ name }) => portalMachineTools.has(name));
    const call = Effect.fn("GmackoPortalRelay.call")(
      function* (name: string, args: Record<string, unknown>) {
        if (!tools.some((tool) => tool.name === name) || !(yield* stillLinked)) return;
        const response = yield* client.server
          .gmackoPortal({
            params,
            payload: {
              cloudUserId,
              action: "call",
              version: catalog.version,
              name,
              arguments: args,
            },
          })
          .pipe(
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
            Effect.timeout("40 seconds"),
          );
        if ("result" in response && response.version === catalog.version) return response.result;
      },
      Effect.orElseSucceed(() => undefined),
    );
    return { tools, call };
  }).pipe(Effect.orElseSucceed(() => undefined));
  return GmackoPortalRelay.of({ list });
});

export const layer = Layer.effect(GmackoPortalRelay, make);
