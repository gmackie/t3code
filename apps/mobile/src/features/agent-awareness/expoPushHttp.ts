import { ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  makeEnvironmentHttpApiGroupClient,
  makeEnvironmentHttpApiUrlBuilder,
} from "@t3tools/client-runtime/rpc";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import type { ExpoPushConnection } from "./expoPushRegistration";

export function registerExpoPush(token: string | null) {
  return executeConnectedEnvironmentHttpRequest({
    group: "notifications",
    method: "POST",
    url: (urls) => urls.register(),
    timeoutMs: 15_000,
    requestInit: { redirect: "error" },
    request: ({ client, headers, url }) =>
      client.register({ headers, payload: { token } }).pipe(
        // Authorization may have renewed or changed origin before this attempt.
        Effect.map(() => ({
          httpBaseUrl: new URL(url).origin,
          bearerToken: headers.authorization?.startsWith("Bearer ")
            ? headers.authorization.slice("Bearer ".length)
            : null,
          ...(headers.authorization?.startsWith("DPoP ")
            ? { dpopAccessToken: headers.authorization.slice("DPoP ".length) }
            : {}),
        })),
      ),
  });
}

// Forgotten or superseded sessions have no supervisor. Their saved credentials
// may only clear an old registration, never register a new token.
export const clearExpoPush = Effect.fn("ExpoPush.clear")(
  function* ({ httpBaseUrl, bearerToken, dpopAccessToken }: ExpoPushConnection) {
    if (!dpopAccessToken && !bearerToken) return;
    const client = yield* makeEnvironmentHttpApiGroupClient(httpBaseUrl, "notifications");
    const headers = dpopAccessToken
      ? {
          authorization: `DPoP ${dpopAccessToken}`,
          dpop: yield* (yield* ManagedRelay.ManagedRelayDpopSigner).createProof({
            method: "POST",
            url: makeEnvironmentHttpApiUrlBuilder(httpBaseUrl).notifications.register(),
            accessToken: dpopAccessToken,
          }),
        }
      : { authorization: `Bearer ${bearerToken}` };
    yield* client
      .register({ headers, payload: { token: null } })
      .pipe(Effect.catchTags({ EnvironmentAuthInvalidError: () => Effect.void }));
  },
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.timeout("15 seconds"),
);
