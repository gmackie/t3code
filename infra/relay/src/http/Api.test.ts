import * as HttpServer from "effect/http/HttpServer";
import {
  RelayClientAuth,
  RelayClientPrincipal,
  type RelayClientDeviceRecord,
} from "@t3tools/contracts/relay";
import * as EnvironmentLinker from "../environments/EnvironmentLinker.ts";
import * as DpopProofs from "../auth/DpopProofs.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as AgentActivityPublisher from "../agentActivity/AgentActivityPublisher.ts";
import * as Devices from "../agentActivity/Devices.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import { createClerkClient, verifyToken } from "@clerk/backend";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Tracer from "effect/Tracer";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as TestClock from "effect/testing/TestClock";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { EnvironmentId } from "@t3tools/contracts";
import { RelayEnvironmentAuth, RelayApi } from "@t3tools/contracts/relay";
import { RELAY_MANAGED_TUNNEL_RECOVERY_TYP, signRelayJwt } from "@t3tools/shared/relayJwt";
import { verifyOidcJwt, type OidcJsonWebKey } from "../auth/OidcJwt.ts";

import {
  recoverEnvironmentTunnelRecord,
  registerEnvironmentTunnelRecovery,
  resolveManagedEndpointReleaseProvider,
  unlinkEnvironmentRecord,
  verifyRelayClientBearerToken,
  verifyEnvironmentTunnelRecoveryProof,
} from "./Api.ts";
import * as RelayHttpApi from "./Api.ts";
import { PortalGrant, PortalGrantError } from "../portal/PortalGrant.ts";
import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as EnvironmentPublishSignatures from "../environments/EnvironmentPublishSignatures.ts";
import * as HeldHooks from "../hooks/HeldHooks.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as ManagedEndpointAllocations from "../environments/ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as HostRequests from "../environments/HostRequests.ts";
import * as ManagedTunnelLimits from "../environments/ManagedTunnelLimits.ts";
import * as T3ChatAccounts from "../t3chat/T3ChatAccounts.ts";

vi.mock("@clerk/backend", () => ({
  createClerkClient: vi.fn(),
  verifyToken: vi.fn(),
}));

it.effect("reports the serving version independently from the database result", () =>
  Effect.gen(function* () {
    const id = "22222222-2222-4222-8222-222222222222";
    const request = Effect.fnUntraced(function* (metadata: unknown, healthy: boolean) {
      const db = Layer.succeed(RelayDb.RelayDb, {
        execute: () => (healthy ? Effect.succeed([]) : Effect.fail("offline")),
      } as unknown as RelayDb.RelayDb["Service"]);
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.health)).pipe(
              Layer.provide(RelayHttpApi.layerHealthApi(metadata)),
              Layer.provide(db),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (app) => Effect.promise(() => app.dispose()),
      );
      const response = yield* Effect.promise(() =>
        app.handler(
          new Request("https://relay.example.test/health", {
            headers: { "x-runway-version": "spoofed" },
          }),
        ),
      );
      expect(response.headers.get("cache-control")).toBe("no-store");
      return response;
    });
    const ok = yield* request({ id }, true);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("x-runway-version")).toBe(id);
    expect(yield* Effect.promise(() => ok.json())).toEqual({ ok: true, service: "relay" });
    const unavailable = yield* request({ id }, false);
    expect(unavailable.status).toBe(500);
    expect(unavailable.headers.get("x-runway-version")).toBe(id);
    expect(yield* Effect.promise(() => unavailable.json())).toMatchObject({
      reason: "database_unavailable",
    });
    for (const metadata of [undefined, { id: "bad value" }]) {
      const legacy = yield* request(metadata, true);
      expect(legacy.status).toBe(200);
      expect(legacy.headers.get("x-runway-version")).toBeNull();
    }
  }),
);

it.effect("reports the serving version on every machine portal reply, as health does", () =>
  Effect.gen(function* () {
    const id = "22222222-2222-4222-8222-222222222222";
    const status = vi.fn((): Effect.Effect<string | null, PortalGrantError> =>
      Effect.succeed(null),
    );
    const httpEffect = yield* HttpRouter.toHttpEffect(
      HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.server)).pipe(
        Layer.provide(RelayHttpApi.layerServerApi),
        Layer.provide(RelayHttpApi.layerEnvironmentAuth),
        Layer.provide([
          Layer.mock(PortalGrant, { endpoint: null, status }),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {
            getForUser: () =>
              Effect.succeed({
                environmentPublicKey: "key",
              } as EnvironmentLinks.RelayLinkedEnvironmentRecord),
          }),
          Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {
            authenticate: (token) =>
              Effect.succeed(
                token === "right"
                  ? Option.some({
                      credentialId: "credential",
                      environmentId: "machine",
                      environmentPublicKey: "key",
                    })
                  : Option.none(),
              ),
          }),
          Layer.mock(AgentActivityPublisher.AgentActivityPublisher, {}),
          Layer.mock(AgentActivityPublisher.AgentActivityPublishRateLimiter, {}),
          Layer.mock(EnvironmentPublishSignatures.EnvironmentPublishSignatures, {}),
          Layer.mock(HeldHooks.HeldHooks, {}),
        ]),
        Layer.provide(HttpServer.layerServices),
      ),
    );
    const request = (metadata: unknown, credential = "right", path = "gmacko-portal") => {
      const handle = HttpEffect.toWebHandler(
        // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- the group's other routes need services this route never uses
        RelayHttpApi.traceRelayHttpRequestWith(httpEffect, Layer.empty).pipe(
          Effect.provideService(RelayHttpApi.VersionMetadata, metadata),
        ) as Effect.Effect<
          HttpServerResponse.HttpServerResponse,
          never,
          HttpServerRequest.HttpServerRequest
        >,
      );
      return Effect.promise(() =>
        handle(
          new Request(`https://relay.example.test/v1/environments/machine/${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
            body: JSON.stringify({ cloudUserId: "alice", action: "list" }),
          }),
        ),
      ).pipe(Effect.map(({ status, headers }) => [status, headers.get("x-runway-version")]));
    };
    expect(yield* request({ id })).toEqual([200, id]);
    expect(yield* request({ id }, "wrong")).toEqual([401, id]);
    status.mockReturnValueOnce(Effect.fail(new PortalGrantError({ reason: "unavailable" })));
    expect(yield* request({ id })).toEqual([500, id]);
    expect(yield* request(undefined)).toEqual([200, null]);
    expect(yield* request({ id: "not a version" }, "wrong")).toEqual([401, null]);
    expect(yield* request({ id }, "right", "other")).toEqual([404, null]);
  }),
);

it.effect("reports the serving version when a machine portal request times out", () =>
  Effect.gen(function* () {
    const id = "22222222-2222-4222-8222-222222222222";
    const web = new Request("https://relay.example.test/v1/environments/machine/gmacko-portal", {
      method: "POST",
    });
    const sent = yield* Deferred.make<HttpServerResponse.HttpServerResponse>();
    yield* HttpEffect.toHandled(
      RelayHttpApi.traceRelayHttpRequestWith(Effect.never, Layer.empty),
      (_request, response) => Deferred.succeed(sent, response),
    ).pipe(
      Effect.provideService(RelayHttpApi.VersionMetadata, { id }),
      Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(web)),
      Effect.scoped,
      Effect.forkChild,
    );
    yield* TestClock.adjust("35 seconds");
    const response = yield* Deferred.await(sent);
    expect([response.status, response.headers["x-runway-version"]]).toEqual([504, id]);
  }),
);

describe("managed endpoint release routing", () => {
  it("uses the persisted provider and rejects a stale T3 lease after switching providers", () => {
    expect(resolveManagedEndpointReleaseProvider({ persistedProvider: "t3_relay" })).toBe(
      "t3_relay",
    );
    expect(resolveManagedEndpointReleaseProvider({ persistedProvider: "cloudflare_tunnel" })).toBe(
      "cloudflare_tunnel",
    );
    expect(
      resolveManagedEndpointReleaseProvider({
        persistedProvider: "cloudflare_tunnel",
        connectorLeaseId: "stale-t3-lease",
      }),
    ).toBeNull();
    expect(resolveManagedEndpointReleaseProvider({ connectorLeaseId: "orphaned-t3-lease" })).toBe(
      "t3_relay",
    );
  });
});

const relaySettings: RelayConfiguration.RelayConfiguration["Service"] = {
  relayIssuer: "https://relay.example.test",
  apns: {
    teamId: "apns-team",
    keyId: "apns-key",
    privateKey: Redacted.make("apns-private-key"),
    bundleId: "com.example.t3",
    environment: "sandbox",
  },
  clerkSecretKey: Redacted.make("clerk-secret-key"),
  clerkPublishableKey: "pk_test_test",
  clerkJwtAudience: "t3-code-relay",
  apnsDeliveryJobSigningSecret: Redacted.make("apns-delivery-secret"),
  cloudMintPrivateKey: Redacted.make("cloud-mint-private-key"),
  cloudMintPublicKey: "cloud-mint-public-key",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
};

it.effect("keeps portal authorization codes, state and app receipts out of relay traces", () =>
  Effect.gen(function* () {
    const spans: Tracer.NativeSpan[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    for (const path of ["/v1/portal/callback", "/v1//PORTAL/%63allback"]) {
      const url = "https://relay.test" + path + "?code=private-code&state=private-state";
      const response = yield* RelayHttpApi.traceRelayHttpRequestWith(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          expect(request.url).toContain("private-code");
          return HttpServerResponse.redirect("t3code-gmacko://callback?receipt=private-receipt");
        }),
        Layer.succeed(Tracer.Tracer, tracer),
      ).pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(new Request(url)),
        ),
      );
      expect(response.headers.location).toContain("private-receipt");
    }
    yield* Effect.yieldNow;
    expect(spans.filter((span) => span.kind === "server")).toHaveLength(2);
    const attributes = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    expect(attributes.join("\n")).not.toContain("private-");
  }),
);

describe("relay client listing routes", () => {
  it.effect("lists pending machines and preserves v1 and v2 device listing", () => {
    const iphone: RelayClientDeviceRecord = {
      deviceId: "iphone",
      label: "iPhone",
      platform: "ios",
      iosMajorVersion: 18,
      appVersion: "1.0.0",
      notifications: {
        enabled: true,
        notifyOnApproval: true,
        notifyOnInput: true,
        notifyOnCompletion: true,
        notifyOnFailure: true,
      },
      liveActivities: { enabled: true },
      updatedAt: "2026-09-09T00:00:00.000Z",
    };
    const android: RelayClientDeviceRecord = {
      ...iphone,
      deviceId: "android",
      label: "Android",
      platform: "android",
      iosMajorVersion: null,
      androidApiLevel: 36,
    };
    const layerHandlers = RelayHttpApi.layerClientApi.pipe(
      HttpRouter.provideRequest(
        Layer.mergeAll(
          Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(RelayDb.RelayTransactions, {}),
          Layer.mock(HookInbox.HookInbox, {}),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          NodeCryptoLayer.layer,
          Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(Devices.Devices, {
            listForUser: ({ userId }) => {
              expect(userId).toBe("user-1");
              return Effect.succeed([iphone, android]);
            },
          }),
          Layer.mock(PortalGrant, { endpoint: null }),
          Layer.mock(T3ChatAccounts.T3ChatAccounts, { available: false }),
          Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, {}),
          Layer.mock(HostRequests.HostRequests, {
            list: (userId) =>
              Effect.sync(() => {
                expect(userId).toBe("user-1");
                return [];
              }),
          }),
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(RelayClientAuth, {
          clientBearer: (effect) =>
            Effect.provideService(effect, RelayClientPrincipal, {
              userId: "user-1",
              token: "test-token",
            }),
        }),
      ),
    );
    return Effect.gen(function* () {
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
              Layer.provide(layerHandlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (app) => Effect.promise(() => app.dispose()),
      );
      const pending = yield* Effect.promise(() =>
        app.handler(
          new Request("https://relay.example.test/v1/client/host-requests", {
            headers: { authorization: "Bearer test-token" },
          }),
        ),
      );
      expect(pending.status).toBe(200);
      expect(yield* Effect.promise(() => pending.json())).toEqual({ requests: [] });
      for (const [version, devices] of [
        ["v1", [iphone]],
        ["v2", [iphone, android]],
      ] as const) {
        const response = yield* Effect.promise(() =>
          app.handler(
            new Request(`https://relay.example.test/${version}/client/devices`, {
              headers: { authorization: "Bearer test-token" },
            }),
          ),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(yield* Effect.promise(() => response.json())).toEqual({ devices });
      }
    }).pipe(Effect.scoped);
  });
});

describe("Cloudflare rate-limit retry hint", () => {
  const provisioningFailed = (cause?: unknown) =>
    new ManagedEndpointProvider.ManagedEndpointProvisioningFailed({
      userId: "user-1",
      environmentId: "env-1",
      stage: "ensure-tunnel",
      ...(cause === undefined
        ? {}
        : {
            cause: new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "list",
              cause,
            }),
          }),
    });

  const linkResponse = (failure: ManagedEndpointProvider.ManagedEndpointProvisioningFailed) => {
    const layerHandlers = RelayHttpApi.layerClientApi.pipe(
      HttpRouter.provideRequest(
        Layer.mergeAll(
          Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(RelayDb.RelayTransactions, {}),
          Layer.mock(HookInbox.HookInbox, {}),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          NodeCryptoLayer.layer,
          Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, { link: () => Effect.fail(failure) }),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(Devices.Devices, {}),
          Layer.mock(PortalGrant, { endpoint: null }),
          Layer.mock(T3ChatAccounts.T3ChatAccounts, { available: false }),
          Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, {}),
          Layer.mock(HostRequests.HostRequests, {}),
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(RelayClientAuth, {
          clientBearer: (effect) =>
            Effect.provideService(effect, RelayClientPrincipal, {
              userId: "user-1",
              token: "test-token",
            }),
        }),
      ),
    );
    return Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
            Layer.provide(layerHandlers),
            Layer.provide(HttpServer.layerServices),
          ),
          { disableLogger: true },
        ),
      ),
      (app) => Effect.promise(() => app.dispose()),
    ).pipe(
      Effect.flatMap((app) =>
        Effect.promise(() =>
          app.handler(
            new Request("https://relay.example.test/v1/client/environment-links", {
              method: "POST",
              headers: { authorization: "Bearer test-token", "content-type": "application/json" },
              body: JSON.stringify({
                proof: "signed-proof",
                notificationsEnabled: true,
                liveActivitiesEnabled: true,
                managedTunnelsEnabled: true,
              }),
            }),
          ),
        ),
      ),
    );
  };

  it.effect("tells a link refused during a Cloudflare pause when to retry", () =>
    Effect.gen(function* () {
      const paused = yield* linkResponse(
        provisioningFailed(
          new ManagedEndpointProvider.CloudflareApiPaused({ retryAfterMillis: 24_100 }),
        ),
      );
      expect(paused.status).toBe(503);
      expect(paused.headers.get("retry-after")).toBe("25");

      const other = yield* linkResponse(provisioningFailed());
      expect(other.status).toBe(503);
      expect(other.headers.get("retry-after")).toBeNull();
    }).pipe(Effect.scoped),
  );
});

describe("relay client authentication", () => {
  it.effect("preserves the existing Clerk session JWT path", () =>
    Effect.gen(function* () {
      vi.mocked(verifyToken).mockResolvedValue({
        sub: "user_session",
        aud: relaySettings.clerkJwtAudience,
      } as never);

      expect(yield* verifyRelayClientBearerToken(relaySettings, "session-token")).toEqual({
        sub: "user_session",
        mode: "clerk_session_bearer",
      });
      expect(verifyToken).toHaveBeenCalledWith("session-token", {
        secretKey: "clerk-secret-key",
        audience: relaySettings.clerkJwtAudience,
      });
      expect(createClerkClient).not.toHaveBeenCalled();
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          vi.mocked(verifyToken).mockReset();
          vi.mocked(createClerkClient).mockReset();
        }),
      ),
    ),
  );

  it.effect("falls back to Clerk OAuth token verification for the headless CLI", () =>
    Effect.gen(function* () {
      vi.mocked(verifyToken).mockRejectedValue(new Error("not a session JWT"));
      vi.mocked(createClerkClient).mockReturnValue({
        authenticateRequest: vi.fn().mockResolvedValue({
          isAuthenticated: true,
          toAuth: () => ({ userId: "user_oauth" }),
        }),
      } as never);

      expect(yield* verifyRelayClientBearerToken(relaySettings, "oauth-token")).toEqual({
        sub: "user_oauth",
        mode: "clerk_oauth_bearer",
      });
      expect(createClerkClient).toHaveBeenCalledWith({
        secretKey: "clerk-secret-key",
        publishableKey: "pk_test_test",
      });
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          vi.mocked(verifyToken).mockReset();
          vi.mocked(createClerkClient).mockReset();
        }),
      ),
    ),
  );

  it.effect("accepts a Nathan EdDSA token and does not ask Clerk", () =>
    Effect.gen(function* () {
      const signed = yield* Effect.promise(() =>
        signEdDsaToken({
          iss: "https://id.gmac.io/api/auth",
          aud: "t3-connect",
          sub: "nathan-user",
        }),
      );
      const verified = yield* verifyRelayClientBearerToken(
        {
          ...relaySettings,
          oidcIssuer: "https://id.gmac.io/api/auth",
          oidcAudience: "t3-connect",
        },
        signed.token,
        { jwks: [signed.jwk] },
      );
      expect(verified).toEqual({ sub: "nathan-user", mode: "oidc_bearer" });
      expect(verifyToken).not.toHaveBeenCalled();
      expect(
        yield* Effect.promise(() =>
          verifyOidcJwt({
            token: signed.token,
            issuer: "https://id.gmac.io/api/auth",
            audience: "clerk",
            keys: [signed.jwk],
          }),
        ).pipe(Effect.exit),
      ).toMatchObject({ _tag: "Failure" });
    }),
  );
});

describe("relay DPoP token exchange", () => {
  it.effect("exchanges a Nathan ID token and rejects one with the wrong audience", () =>
    Effect.gen(function* () {
      const issuer = "https://issuer.exchange.test";
      const audience = "t3-connect";
      const signed = yield* Effect.promise(() =>
        signEdDsaToken({
          iss: issuer,
          aud: audience,
          sub: "nathan-user",
        }),
      );
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        if (String(input) === `${issuer}/.well-known/openid-configuration`) {
          return Response.json({ jwks_uri: `${issuer}/jwks` });
        }
        if (String(input) === `${issuer}/jwks`) return Response.json({ keys: [signed.jwk] });
        throw new Error("Unexpected fetch");
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          fetchSpy.mockRestore();
        }),
      );
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.token)).pipe(
              Layer.provide(
                RelayHttpApi.layerTokenApi.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      NodeCryptoLayer.layer,
                      Layer.succeed(RelayConfiguration.RelayConfiguration, {
                        ...relaySettings,
                        oidcIssuer: issuer,
                        oidcAudience: audience,
                      }),
                      Layer.mock(DpopProofs.DpopProofReplay, {
                        verifyAndConsume: () => Effect.succeed("proof-thumbprint"),
                      }),
                      Layer.mock(RelayTokens.RelayTokens, {
                        resolveDpopAccessTokenScopes: () => ["environment:status"],
                        issueDpopAccessToken: ({ userId, proofKeyThumbprint }) =>
                          Effect.succeed(`${userId}:${proofKeyThumbprint}`),
                      }),
                    ),
                  ),
                ),
              ),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (app) => Effect.promise(() => app.dispose()),
      );
      const exchange = (subjectToken: string) =>
        app.handler(
          new Request("https://relay.example.test/v1/client/dpop-token", {
            method: "POST",
            headers: { dpop: "test-proof" },
            body: new URLSearchParams({
              grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
              subject_token: subjectToken,
              subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
              requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
              resource: "https://relay.example.test",
              scope: "environment:status",
              client_id: "t3-mobile",
            }),
          }),
        );
      const accepted = yield* Effect.promise(() => exchange(signed.token));
      expect(accepted.status).toBe(200);
      expect(yield* Effect.promise(() => accepted.json())).toMatchObject({
        access_token: "nathan-user:proof-thumbprint",
        token_type: "DPoP",
      });
      const rejected = yield* Effect.promise(() =>
        signEdDsaToken({ iss: issuer, aud: "wrong-audience", sub: "nathan-user" }, signed.keyPair),
      );
      const denied = yield* Effect.promise(() => exchange(rejected.token));
      expect(denied.status).toBe(401);
    }),
  );
});

async function signEdDsaToken(payload: Record<string, unknown>, keys?: CryptoKeyPair) {
  const keyPair =
    keys ?? (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]));
  // A fixed epoch stays inside the verifier's 60s skew without reading the wall clock.
  const now = 4_000_000_000;
  const header = base64Url(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: "key-1" }));
  const body = base64Url(JSON.stringify({ iat: now, exp: now + 300, ...payload }));
  const signature = base64UrlBytes(
    new Uint8Array(
      await crypto.subtle.sign(
        { name: "Ed25519" },
        keyPair.privateKey,
        new TextEncoder().encode(`${header}.${body}`),
      ),
    ),
  );
  const jwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as OidcJsonWebKey;
  return {
    keyPair,
    token: `${header}.${body}.${signature}`,
    jwk: { ...jwk, kid: "key-1", alg: "EdDSA" },
  };
}

function base64Url(value: string): string {
  return base64UrlBytes(new TextEncoder().encode(value));
}

function base64UrlBytes(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

describe("relay environment authentication", () => {
  it.effect("preserves credential lookup persistence failures as internal errors", () => {
    const failure = new EnvironmentCredentials.EnvironmentCredentialAuthenticatePersistenceError({
      stage: "lookup-credential",
      cause: "database unavailable",
    });
    const credentials: EnvironmentCredentials.EnvironmentCredentials["Service"] = {
      create: () => Effect.die("unused create"),
      authenticate: () => Effect.fail(failure),
      revokeForEnvironmentPublicKey: () => Effect.die("unused revoke"),
      pruneRevoked: Effect.die("unused pruneRevoked"),
    };

    return Effect.gen(function* () {
      const auth = yield* RelayEnvironmentAuth;
      const error = yield* Effect.flip(
        auth.environmentBearer(Effect.succeed(HttpServerResponse.empty()), {
          credential: Redacted.make("environment-credential"),
          endpoint: {} as never,
          group: {} as never,
        }),
      );

      expect(Predicate.isTagged(error, "RelayInternalError")).toBe(true);
      if (Predicate.isTagged(error, "RelayInternalError")) {
        expect(error.reason).toBe("persistence_failed");
      }
    }).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request("https://relay.test/v1/server/link")),
      ),
      Effect.provideService(HttpServerRequest.ParsedSearchParams, {}),
      Effect.provideService(HttpRouter.RouteContext, {
        params: {},
        route: {} as never,
      }),
      Effect.provide(
        RelayHttpApi.layerEnvironmentAuth.pipe(
          Layer.provide(Layer.succeed(EnvironmentCredentials.EnvironmentCredentials, credentials)),
        ),
      ),
      Effect.scoped,
    );
  });
});

function layerRelayUnlinkTest(input?: {
  readonly withTransaction?: RelayDb.RelayTransactions["Service"]["withTransaction"];
  readonly getForUser?: EnvironmentLinks.EnvironmentLinks["Service"]["getForUser"];
  readonly revokeForUser?: EnvironmentLinks.EnvironmentLinks["Service"]["revokeForUser"];
  readonly revokeCredential?: EnvironmentCredentials.EnvironmentCredentials["Service"]["revokeForEnvironmentPublicKey"];
  readonly prepareDeprovision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["prepareDeprovision"];
  readonly deprovision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["deprovision"];
  readonly provision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["provision"];
  readonly reconcileOrigin?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["reconcileOrigin"];
  readonly release?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["release"];
  readonly clearInbox?: HookInbox.HookInbox["Service"]["clear"];
}) {
  return Layer.mergeAll(
    Layer.mock(HookInbox.HookInbox, {
      clear: input?.clearInbox ?? (() => Effect.void),
    }),
    Layer.succeed(
      RelayDb.RelayTransactions,
      RelayDb.RelayTransactions.of({
        withTransaction: input?.withTransaction ?? ((effect) => effect),
      }),
    ),
    Layer.succeed(
      EnvironmentLinks.EnvironmentLinks,
      EnvironmentLinks.EnvironmentLinks.of({
        upsert: () => Effect.die("unused upsert"),
        listDeliveryUsersForEnvironment: () => Effect.die("unused listDeliveryUsersForEnvironment"),
        listForUser: () => Effect.die("unused listForUser"),
        getForUser: input?.getForUser ?? (() => Effect.succeed(null)),
        findActiveManagedForEnvironment: () => Effect.die("unused findActiveManagedForEnvironment"),
        updateLiveActivityPreference: () =>
          Effect.die("unexpected Live Activity preference update"),
        setHoldWebhooksWhileOffline: () => Effect.die("unused setHoldWebhooksWhileOffline"),
        revokeForUser: input?.revokeForUser ?? (() => Effect.succeed(false)),
        pruneRevoked: Effect.die("unused pruneRevoked"),
      }),
    ),
    Layer.succeed(
      EnvironmentCredentials.EnvironmentCredentials,
      EnvironmentCredentials.EnvironmentCredentials.of({
        create: () => Effect.die("unused create"),
        authenticate: () => Effect.die("unused authenticate"),
        revokeForEnvironmentPublicKey: input?.revokeCredential ?? (() => Effect.succeed(false)),
        pruneRevoked: Effect.die("unused pruneRevoked"),
      }),
    ),
    Layer.succeed(
      ManagedEndpointProvider.ManagedEndpointProvider,
      ManagedEndpointProvider.ManagedEndpointProvider.of({
        provision: input?.provision ?? (() => Effect.die("unused provision")),
        reconcileOrigin: input?.reconcileOrigin ?? (() => Effect.succeed("ready")),
        prepareDeprovision: input?.prepareDeprovision ?? (() => Effect.succeed(null)),
        deprovision: input?.deprovision ?? (() => Effect.succeed(true)),
        release: input?.release ?? (() => Effect.die("unused release")),
      }),
    ),
  );
}

const linkedEnvironmentRecord = {
  environmentId: EnvironmentId.make("environment-1"),
  label: "Environment 1",
  endpoint: {
    httpBaseUrl: "https://environment-1.example.test/",
    wsBaseUrl: "wss://environment-1.example.test/ws",
    providerKind: "cloudflare_tunnel",
  },
  environmentPublicKey: "public-key",
  linkedAt: "2026-07-28T00:00:00.000Z",
  updatedAt: "2026-07-28T00:00:00.000Z",
} as const;

describe("relay managed tunnel recovery", () => {
  it.effect("binds recovery requests to the host, cloud user, and T3 service origin", () =>
    Effect.gen(function* () {
      const keyPair = NodeCrypto.generateKeyPairSync("ed25519", {
        privateKeyEncoding: { format: "pem", type: "pkcs8" },
        publicKeyEncoding: { format: "pem", type: "spki" },
      });
      const now = yield* DateTime.now;
      const issuedAt = Math.floor(now.epochMilliseconds / 1_000);
      const proof = yield* signRelayJwt({
        privateKey: keyPair.privateKey,
        typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
        payload: {
          iss: "t3-env:environment-1",
          aud: "https://relay.example.test",
          sub: "environment-1",
          jti: "recovery-proof",
          iat: issuedAt,
          exp: issuedAt + 60,
          action: "recover",
          environmentId: "environment-1",
          cloudUserId: "user-1",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        },
      });
      const request = {
        action: "recover" as const,
        proof,
        userId: "user-1",
        environmentId: "environment-1",
        environmentPublicKey: keyPair.publicKey,
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      };

      yield* verifyEnvironmentTunnelRecoveryProof(request);

      const wrongOwner = yield* Effect.flip(
        verifyEnvironmentTunnelRecoveryProof({ ...request, userId: "user-2" }),
      );
      expect(wrongOwner).toMatchObject({ _tag: "Unauthorized" });

      const wrongOrigin = yield* Effect.flip(
        verifyEnvironmentTunnelRecoveryProof({
          ...request,
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 5432 },
        }),
      );
      expect(wrongOrigin).toMatchObject({ _tag: "Unauthorized" });

      const wrongAction = yield* Effect.flip(
        verifyEnvironmentTunnelRecoveryProof({
          action: "register",
          proof,
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: keyPair.publicKey,
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      );
      expect(wrongAction).toMatchObject({ _tag: "Unauthorized" });
    }).pipe(
      Effect.provideService(RelayConfiguration.RelayConfiguration, relaySettings),
      Effect.provide(NodeCryptoLayer.layerSignature),
    ),
  );

  it.effect("rejects a signed registration proof for a different origin", () =>
    Effect.gen(function* () {
      const keyPair = NodeCrypto.generateKeyPairSync("ed25519", {
        privateKeyEncoding: { format: "pem", type: "pkcs8" },
        publicKeyEncoding: { format: "pem", type: "spki" },
      });
      const now = yield* DateTime.now;
      const issuedAt = Math.floor(now.epochMilliseconds / 1_000);
      const proof = yield* signRelayJwt({
        privateKey: keyPair.privateKey,
        typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
        payload: {
          iss: "t3-env:environment-1",
          aud: "https://relay.example.test",
          sub: "environment-1",
          jti: "registration-origin-proof",
          iat: issuedAt,
          exp: issuedAt + 60,
          action: "register",
          environmentId: "environment-1",
          cloudUserId: "user-1",
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        },
      });

      const error = yield* Effect.flip(
        verifyEnvironmentTunnelRecoveryProof({
          action: "register",
          proof,
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: keyPair.publicKey,
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 5432 },
        }),
      );

      expect(error).toMatchObject({ _tag: "Unauthorized" });
    }).pipe(
      Effect.provideService(RelayConfiguration.RelayConfiguration, relaySettings),
      Effect.provide(NodeCryptoLayer.layerSignature),
    ),
  );

  it.effect("registers recovery for an existing tunnel without provisioning it", () => {
    let recoveryEnabledFor: {
      readonly userId: string;
      readonly environmentId: string;
      readonly tunnelId: string;
      readonly environmentPublicKey: string;
      readonly origin: { readonly localHttpHost: string; readonly localHttpPort: number };
    } | null = null;

    return Effect.gen(function* () {
      expect(
        yield* registerEnvironmentTunnelRecovery({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      ).toEqual({ status: "ready" });
      expect(recoveryEnabledFor).toEqual({
        userId: "user-1",
        environmentId: "environment-1",
        tunnelId: "existing-tunnel",
        environmentPublicKey: "public-key",
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerRelayUnlinkTest({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
            provision: () => Effect.die("registration must not provision a tunnel"),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: (input) =>
              Effect.sync(() => {
                recoveryEnabledFor = input;
                return true;
              }),
          }),
        ),
      ),
    );
  });

  it.effect("requests recovery without enabling a stale tunnel", () => {
    let recoveryEnabled = false;

    return Effect.gen(function* () {
      expect(
        yield* registerEnvironmentTunnelRecovery({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
          tunnelId: "deleted-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      ).toEqual({ status: "recovery_required" });
      expect(recoveryEnabled).toBe(false);
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerRelayUnlinkTest({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
            reconcileOrigin: () => Effect.succeed("recovery_required"),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: () =>
              Effect.sync(() => {
                recoveryEnabled = true;
                return true;
              }),
          }),
        ),
      ),
    );
  });

  it.effect("rejects recovery registration for a different environment key", () => {
    let recoveryEnabled = false;

    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        registerEnvironmentTunnelRecovery({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "different-public-key",
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      );

      expect(error).toMatchObject({ _tag: "Unauthorized" });
      expect(recoveryEnabled).toBe(false);
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerRelayUnlinkTest({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: () =>
              Effect.sync(() => {
                recoveryEnabled = true;
                return true;
              }),
          }),
        ),
      ),
    );
  });

  it.effect("recovers a linked environment and marks its tunnel as recoverable", () => {
    let recoveryEnabledFor: {
      readonly userId: string;
      readonly environmentId: string;
      readonly tunnelId: string;
      readonly environmentPublicKey: string;
    } | null = null;
    const runtime = {
      providerKind: "cloudflare_tunnel" as const,
      connectorToken: "replacement-token",
      tunnelId: "replacement-tunnel",
    };

    return Effect.gen(function* () {
      expect(
        yield* recoverEnvironmentTunnelRecord({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      ).toEqual({
        endpoint: linkedEnvironmentRecord.endpoint,
        endpointRuntime: runtime,
      });
      expect(recoveryEnabledFor).toEqual({
        userId: "user-1",
        environmentId: "environment-1",
        tunnelId: "replacement-tunnel",
        environmentPublicKey: "public-key",
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerRelayUnlinkTest({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
            provision: () =>
              Effect.succeed({
                endpoint: linkedEnvironmentRecord.endpoint,
                runtime,
              }),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: (input) =>
              Effect.sync(() => {
                recoveryEnabledFor = input;
                return true;
              }),
          }),
        ),
      ),
    );
  });

  it.effect("rejects a credential from a different environment owner", () => {
    let provisioned = false;

    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        recoverEnvironmentTunnelRecord({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "different-public-key",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      );
      expect(error).toMatchObject({ _tag: "Unauthorized" });
      expect(provisioned).toBe(false);
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerRelayUnlinkTest({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
            provision: () =>
              Effect.sync(() => {
                provisioned = true;
                return {
                  endpoint: linkedEnvironmentRecord.endpoint,
                  runtime: { providerKind: "cloudflare_tunnel", connectorToken: "token" },
                };
              }),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: () => Effect.die("unused"),
          }),
        ),
      ),
    );
  });
});

describe("relay environment unlink", () => {
  it.effect(
    "drops the unlinked endpoint's held webhooks, even if clearing or teardown fails",
    () => {
      const cleared: Array<string> = [];
      const endpointKey = "0123456789abcdef";
      const unlink = (clearFails: boolean, teardownFails = false) =>
        unlinkEnvironmentRecord({
          userId: "user-1",
          environmentId: "environment-1",
          managedEndpointNamespace: "dev",
        }).pipe(
          Effect.provide(
            layerRelayUnlinkTest({
              getForUser: () => Effect.succeed(linkedEnvironmentRecord),
              revokeForUser: () => Effect.succeed(true),
              prepareDeprovision: () =>
                Effect.succeed({
                  userId: "user-1",
                  environmentId: "environment-1",
                  hostname: "dev-0123456789abcdef.example.test",
                  tunnelId: "tunnel-1",
                  tunnelName: `t3coderelay-managedendpoint-dev-${endpointKey}`,
                  dnsRecordId: "dns-1",
                  readyAt: "2026-07-28T00:00:00.000Z",
                  tunnelReleasedAt: null,
                  origin: null,
                  updatedAt: "2026-07-28T00:00:00.000Z",
                  generation: 1,
                }),
              clearInbox: (input) =>
                clearFails
                  ? Effect.fail(
                      new HookInbox.HookInboxError({
                        operation: "clear",
                        endpointKey: input.endpointKey,
                        cause: new Error("unavailable"),
                      }),
                    )
                  : Effect.sync(() => void cleared.push(input.endpointKey)),
              ...(teardownFails
                ? {
                    deprovision: (input) =>
                      Effect.fail(
                        new ManagedEndpointProvider.ManagedEndpointDeprovisioningFailed({
                          userId: input.userId,
                          environmentId: input.environmentId,
                          stage: "delete-tunnel",
                          cause: new Error("unavailable"),
                        }),
                      ),
                  }
                : {}),
            }),
          ),
        );
      return Effect.gen(function* () {
        expect(yield* unlink(false)).toBe(true);
        expect(cleared).toEqual([endpointKey]);
        expect(yield* unlink(true)).toBe(true);
        // A later link under another key shares the inbox, so it is emptied before teardown can fail.
        yield* unlink(false, true).pipe(Effect.flip);
        expect(cleared).toEqual([endpointKey, endpointKey]);
      });
    },
  );

  it.effect("commits database revocation before deprovisioning the managed endpoint", () => {
    const calls: Array<string> = [];
    const deprovisionTarget = {
      userId: "user-1",
      environmentId: "environment-1",
      hostname: "environment-1.example.test",
      tunnelId: "tunnel-1",
      tunnelName: "environment-1-tunnel",
      dnsRecordId: "dns-1",
      readyAt: "2026-07-28T00:00:00.000Z",
      origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      updatedAt: "generation-before-unlink",
      generation: 1,
      tunnelReleasedAt: null,
    } satisfies ManagedEndpointProvider.ManagedEndpointDeprovisionTarget;

    return Effect.gen(function* () {
      expect(
        yield* unlinkEnvironmentRecord({
          userId: "user-1",
          environmentId: "environment-1",
        }),
      ).toBe(true);
      expect(calls).toEqual([
        "lookup",
        "prepare",
        "transaction",
        "link",
        "credential",
        "deprovision",
      ]);
    }).pipe(
      Effect.provide(
        layerRelayUnlinkTest({
          withTransaction: (effect) => {
            calls.push("transaction");
            return effect;
          },
          getForUser: () =>
            Effect.sync(() => {
              calls.push("lookup");
              return linkedEnvironmentRecord;
            }),
          revokeForUser: () =>
            Effect.sync(() => {
              calls.push("link");
              return true;
            }),
          revokeCredential: () =>
            Effect.sync(() => {
              calls.push("credential");
              return true;
            }),
          prepareDeprovision: () =>
            Effect.sync(() => {
              calls.push("prepare");
              return deprovisionTarget;
            }),
          deprovision: (request) =>
            Effect.sync(() => {
              expect(request.target).toBe(deprovisionTarget);
              calls.push("deprovision");
              return true;
            }),
        }),
      ),
    );
  });

  it.effect("binds unlink teardown to the revoked link's connector lease", () => {
    const requests: Array<
      Parameters<ManagedEndpointProvider.ManagedEndpointProvider["Service"]["deprovision"]>[0]
    > = [];
    return Effect.gen(function* () {
      yield* unlinkEnvironmentRecord({
        userId: "user-1",
        environmentId: "environment-1",
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ connectorLeaseId: "lease-link-1" });
    }).pipe(
      Effect.provide(
        layerRelayUnlinkTest({
          getForUser: () =>
            Effect.succeed({
              ...linkedEnvironmentRecord,
              endpoint: {
                ...linkedEnvironmentRecord.endpoint,
                providerKind: "t3_relay" as const,
                connectorLeaseId: "lease-link-1",
              },
            }),
          revokeForUser: () => Effect.succeed(true),
          revokeCredential: () => Effect.succeed(true),
          deprovision: (request) => Effect.sync(() => requests.push(request)).pipe(Effect.as(true)),
        }),
      ),
    );
  });

  it.effect("recovers a revoked link lease when retrying external teardown", () => {
    const deprovisioned: Array<{ readonly connectorLeaseId?: string }> = [];
    return Effect.gen(function* () {
      expect(
        yield* unlinkEnvironmentRecord({
          userId: "user-1",
          environmentId: "environment-1",
        }),
      ).toBe(false);
      expect(deprovisioned).toEqual([{ connectorLeaseId: "lease-retry-1" }]);
    }).pipe(
      Effect.provide(
        layerRelayUnlinkTest({
          getForUser: (input) =>
            Effect.succeed(
              input.includeRevoked
                ? {
                    ...linkedEnvironmentRecord,
                    endpoint: {
                      ...linkedEnvironmentRecord.endpoint,
                      providerKind: "t3_relay" as const,
                      connectorLeaseId: "lease-retry-1",
                    },
                  }
                : null,
            ),
          deprovision: (input) =>
            Effect.sync(() =>
              deprovisioned.push(
                input.connectorLeaseId === undefined
                  ? {}
                  : { connectorLeaseId: input.connectorLeaseId },
              ),
            ).pipe(Effect.as(true)),
        }),
      ),
    );
  });

  it.effect("does not tear down a link generation replaced during unlink", () => {
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      expect(
        yield* unlinkEnvironmentRecord({
          userId: "user-1",
          environmentId: "environment-1",
        }),
      ).toBe(false);
      expect(calls).toEqual(["lookup", "prepare", "revoke:generation-1"]);
    }).pipe(
      Effect.provide(
        layerRelayUnlinkTest({
          getForUser: () =>
            Effect.sync(() => {
              calls.push("lookup");
              return { ...linkedEnvironmentRecord, updatedAt: "generation-1" };
            }),
          prepareDeprovision: () =>
            Effect.sync(() => {
              calls.push("prepare");
              return null;
            }),
          revokeForUser: (input) =>
            Effect.sync(() => {
              calls.push(`revoke:${input.expectedUpdatedAt}`);
              return false;
            }),
          deprovision: () => Effect.sync(() => calls.push("deprovision")).pipe(Effect.as(true)),
        }),
      ),
    );
  });

  it.effect("does not retry teardown after a revoked link is concurrently relinked", () => {
    let lookup = 0;
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      expect(
        yield* unlinkEnvironmentRecord({
          userId: "user-1",
          environmentId: "environment-1",
        }),
      ).toBe(false);
      expect(calls).toEqual(["prepare"]);
    }).pipe(
      Effect.provide(
        layerRelayUnlinkTest({
          getForUser: (input) =>
            Effect.sync(() => {
              lookup += 1;
              if (lookup === 1) return null;
              if (input.includeRevoked) return linkedEnvironmentRecord;
              return { ...linkedEnvironmentRecord, updatedAt: "new-generation" };
            }),
          prepareDeprovision: () =>
            Effect.sync(() => {
              calls.push("prepare");
              return null;
            }),
          deprovision: () => Effect.sync(() => calls.push("deprovision")).pipe(Effect.as(true)),
        }),
      ),
    );
  });
});

describe("host request creation rate limiting", () => {
  it.effect("rejects rate-limited client IPs before invoking host request creation", () => {
    let createCalls = 0;
    const seenKeys: Array<string> = [];
    const layerHandlers = RelayHttpApi.layerHostEnrollmentApi.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          Layer.mock(HostRequests.HostRequests, {
            create: () =>
              Effect.sync(() => {
                createCalls += 1;
                throw new Error("should not reach hostRequests.create");
              }),
          }),
          Layer.succeed(HostRequests.HostRequestRateLimiter, {
            allowCreate: (key) =>
              Effect.sync(() => {
                seenKeys.push(key);
                return false;
              }),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.hostEnrollment)).pipe(
              Layer.provide(layerHandlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (app) => Effect.promise(() => app.dispose()),
      );
      const response = yield* Effect.promise(() =>
        app.handler(
          new Request("https://relay.example.test/v1/host-requests", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-connecting-ip": "203.0.113.10",
            },
            body: JSON.stringify({ proof: "unverified-proof" }),
          }),
        ),
      );
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe(
        String(HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.periodSeconds),
      );
      expect(seenKeys).toEqual(["203.0.113.10"]);
      expect(createCalls).toBe(0);
    }).pipe(Effect.scoped);
  });
});
