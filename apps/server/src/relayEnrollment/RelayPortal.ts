import { RelayEnrollmentError } from "@t3tools/contracts/relayEnrollment";
import { GMACKO_SERVER, gmackoPortalConnection } from "@t3tools/shared/gmackoPortal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as McpRemoteAuth from "../mcp/McpRemoteAuth.ts";
import * as ServerSettings from "../serverSettings.ts";

const TIMEOUT = "15 seconds";

const Identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/));
const EnrollmentIds = Schema.Struct({
  signInClientId: Identifier,
  signInGrantId: Identifier,
  portalGrantId: Identifier,
  gatewayGrantId: Identifier,
});
type EnrollmentIds = typeof EnrollmentIds.Type;
const decodeIds = Schema.decodeUnknownEffect(EnrollmentIds);

/** One signature for each of the two checks. Good for a single request, so never kept or logged. */
export interface RelayAssertions {
  readonly portal: Redacted.Redacted<string>;
  readonly runway: Redacted.Redacted<string>;
}

export interface RelayPortalReply {
  readonly structuredContent?: unknown;
  readonly isError: boolean;
}

const fail = (reason: RelayEnrollmentError["reason"]) => new RelayEnrollmentError({ reason });

/**
 * This machine's own connection to the Portal. T3's shared connection is never used here: it has
 * no place for a signature, and signs in as another client than the one a machine enrolls with.
 */
export class RelayPortal extends Context.Service<
  RelayPortal,
  {
    /** The client this machine registered for its own Portal sign-in. */
    readonly clientId: (origin: string) => Effect.Effect<string, RelayEnrollmentError>;
    /** The IDs to enroll with, only when they belong to this machine's own sign-in. */
    readonly enrollmentIds: (origin: string) => Effect.Effect<EnrollmentIds, RelayEnrollmentError>;
    /**
     * Sends one relay call. `sign` runs once the connection is open, right before the request that
     * carries its result. A failure after that is "offline": the call may still have arrived.
     */
    readonly call: (
      origin: string,
      input: Readonly<Record<string, unknown>>,
      sign: Effect.Effect<RelayAssertions, RelayEnrollmentError>,
    ) => Effect.Effect<RelayPortalReply, RelayEnrollmentError>;
  }
>()("t3/relayEnrollment/RelayPortal") {}

const loadSdk = () =>
  Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
  ]).then(([client, http]) => ({ ...client, ...http }));

const isToolCall = (body: unknown) => {
  if (typeof body !== "string") return false;
  const message: unknown = JSON.parse(body);
  return (
    typeof message === "object" &&
    message !== null &&
    "method" in message &&
    message.method === "tools/call"
  );
};

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const auth = yield* McpRemoteAuth.McpRemoteAuth;
  const fetch = yield* FetchHttpClient.Fetch;

  // Untraced: a span would keep the access token this returns.
  const signIn = Effect.fnUntraced(function* (origin: string) {
    const { mcpServers } = yield* settings.getSettings.pipe(Effect.mapError(() => fail("storage")));
    const config = mcpServers[GMACKO_SERVER];
    const portal = gmackoPortalConnection(config);
    if (
      !portal?.enabled ||
      portal.origin !== origin ||
      config?.transport.type !== "http" ||
      config.transport.auth === undefined
    ) {
      return yield* fail("ownPortal");
    }
    const { transport } = config;
    const credential = yield* auth
      .accessToken({
        name: GMACKO_SERVER,
        transport: { ...transport, auth: config.transport.auth },
      })
      .pipe(
        Effect.mapError((error) =>
          fail(error._tag === "McpTokenRefreshUnavailable" ? "portalUnavailable" : "portalSignIn"),
        ),
      );
    if (credential.clientId === null) return yield* fail("portalSignIn");
    return { accessToken: credential.accessToken, clientId: credential.clientId };
  });

  const enrollmentIds = Effect.fn("RelayPortal.enrollmentIds")(function* (origin: string) {
    const { accessToken, clientId } = yield* signIn(origin);
    const { status, body } = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(`${origin}/relay/enrollment-ids`, {
          headers: { authorization: `Bearer ${accessToken}` },
          redirect: "error",
          signal,
        });
        const answer: unknown = response.ok ? await response.json() : undefined;
        return { status: response.status, body: answer };
      },
      catch: () => fail("portalUnavailable"),
    }).pipe(
      Effect.timeoutOrElse({
        duration: TIMEOUT,
        orElse: () => Effect.fail(fail("portalUnavailable")),
      }),
    );
    if (status === 401 || status === 403) return yield* fail("portalSignIn");
    if (status === 409) return yield* fail("portalConsent");
    if (status !== 200) return yield* fail("portalUnavailable");
    const ids = yield* decodeIds(body).pipe(Effect.mapError(() => fail("portalUnavailable")));
    // The shared relay could get an answer here too. Its IDs must never enroll a machine.
    if (ids.signInClientId !== clientId) return yield* fail("ownPortal");
    return ids;
  });

  // Not the shared MCP pool: it adds headers to a whole connection and resends after a 401. This
  // connection serves one call, and its signatures leave with that request or not at all.
  const call = Effect.fn("RelayPortal.call")(function* (
    origin: string,
    input: Readonly<Record<string, unknown>>,
    sign: Effect.Effect<RelayAssertions, RelayEnrollmentError>,
  ) {
    const { accessToken } = yield* signIn(origin);
    let assertions: RelayAssertions | undefined;
    const send: typeof globalThis.fetch = async (url, init) => {
      if (init?.method === "GET") return new Response(null, { status: 405 });
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${accessToken}`);
      if (isToolCall(init?.body)) {
        const once = assertions;
        assertions = undefined;
        if (once === undefined) throw new Error("A relay call is sent once.");
        headers.set("relay-machine-assertion", Redacted.value(once.portal));
        headers.set("relay-runway-assertion", Redacted.value(once.runway));
      }
      return fetch(url, { ...init, headers, redirect: "error" });
    };
    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: async () => {
          const sdk = await loadSdk();
          return {
            client: new sdk.Client({ name: "t3-code", version: "1.0.0" }),
            transport: new sdk.StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
              fetch: send,
            }),
          };
        },
        catch: () => fail("portalUnavailable"),
      }),
      ({ client, transport }) =>
        Effect.gen(function* () {
          yield* Effect.tryPromise({
            // The SDK's transport classes predate exactOptionalPropertyTypes.
            try: (signal) =>
              client.connect(transport as Parameters<typeof client.connect>[0], { signal }),
            catch: () => fail("portalUnavailable"),
          }).pipe(
            Effect.timeoutOrElse({
              duration: TIMEOUT,
              orElse: () => Effect.fail(fail("portalUnavailable")),
            }),
          );
          assertions = yield* sign;
          const result = yield* Effect.tryPromise({
            try: (signal) =>
              client.callTool({ name: "portal_call", arguments: { ...input } }, undefined, {
                signal,
              }),
            catch: () => fail("offline"),
          }).pipe(
            Effect.timeoutOrElse({
              duration: "40 seconds",
              orElse: () => Effect.fail(fail("offline")),
            }),
          );
          return {
            isError: result.isError === true,
            ...(result.structuredContent === undefined
              ? {}
              : { structuredContent: result.structuredContent }),
          };
        }),
      ({ client }) => Effect.promise(() => client.close()).pipe(Effect.ignoreCause),
    );
  });

  return RelayPortal.of({
    clientId: Effect.fn("RelayPortal.clientId")(function* (origin) {
      return (yield* signIn(origin)).clientId;
    }),
    enrollmentIds,
    call,
  });
});

export const layer = Layer.effect(RelayPortal, make);
