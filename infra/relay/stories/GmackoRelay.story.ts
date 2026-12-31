import { describe, expect, it, vi } from "@effect/vitest";
import type { RelayManagedEndpointProvider } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as AccountDeletion from "../src/accounts/AccountDeletion.ts";
import * as OidcJwt from "../src/auth/OidcJwt.ts";
import * as EnvironmentLinker from "../src/environments/EnvironmentLinker.ts";
import * as EnvironmentLinks from "../src/environments/EnvironmentLinks.ts";
import * as ManagedEndpointProvider from "../src/environments/ManagedEndpointProvider.ts";
import * as RelayHttpApi from "../src/http/Api.ts";
import * as RelaySchema from "../src/persistence/schema.ts";
import * as Crypto from "../testkit/story/Crypto.ts";
import * as Story from "../testkit/story/Story.ts";

const ORIGIN = { localHttpHost: "127.0.0.1", localHttpPort: 3773 } as const;

/** Links with a host that advertises these transports; the relay's preference picks one. */
const linkVia = (
  user: Story.UserRef,
  host: Story.HostRef,
  supported: ReadonlyArray<RelayManagedEndpointProvider>,
  expectedStatus = 200,
): ReadonlyArray<Story.StoryStep> => {
  const capabilities = {
    notificationsEnabled: true,
    liveActivitiesEnabled: true,
    managedTunnelsEnabled: true,
  };
  let provider: RelayManagedEndpointProvider | undefined;
  const post = (state: Story.StoryState, path: string, body: unknown) =>
    state.http("POST", path, {
      headers: {
        authorization: `Bearer ${state.ensureUser(user).sessionToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  return [
    Story.do(`${user.userId} requests a ${supported.join("/")} challenge`, (state) =>
      Effect.gen(function* () {
        const res = yield* post(state, "/v1/client/environment-link-challenges", {
          ...capabilities,
          supportedManagedEndpointProviders: supported,
        });
        const body = res.body as {
          readonly challenge: string;
          readonly managedEndpointProvider: RelayManagedEndpointProvider;
        };
        state.lastChallenge = body.challenge;
        provider = body.managedEndpointProvider;
      }),
    ),
    Story.ok({ managedEndpointProvider: supported[0] }),
    Story.do(`${user.userId} links ${host.id}`, (state) =>
      Effect.gen(function* () {
        const proof = yield* Crypto.signLinkProof({
          host: state.ensureHost(host),
          challenge: state.lastChallenge!,
          nowSeconds: yield* state.nowSeconds,
          endpoint: {
            httpBaseUrl: `https://${host.id}.${Crypto.TEST_TUNNEL_DOMAIN}`,
            wsBaseUrl: `wss://${host.id}.${Crypto.TEST_TUNNEL_DOMAIN}`,
            providerKind: provider!,
          },
        });
        const res = yield* post(state, "/v1/client/environment-links", {
          ...capabilities,
          proof,
          managedEndpointProvider: provider,
        });
        if (res.status === 200) yield* state.recordLinkResponse(user, host, res);
      }),
    ),
    Story.status(expectedStatus),
  ];
};

const release = (user: Story.UserRef, host: Story.HostRef, lease: () => string) =>
  Story.do(`${user.userId} releases ${host.id} with a connector lease`, (state) =>
    state
      .http("DELETE", `/v1/client/environment-links/${host.id}/tunnel`, {
        headers: {
          authorization: `Bearer ${state.ensureUser(user).sessionToken}`,
          "x-t3-relay-connector-lease-id": lease(),
        },
      })
      .pipe(Effect.asVoid),
  );

const onlyEndpoint = (state: Story.StoryState) => {
  expect(state.ctx.t3Relay.endpoints.size).toBe(1);
  const [entry] = state.ctx.t3Relay.endpoints;
  return { endpointKey: entry![0], ...entry![1] };
};

const liveTunnels = (state: Story.StoryState) =>
  Array.from(state.ctx.cloudflare.tunnels.values()).filter((tunnel) => tunnel.deletedAt === null);

describe("Spec: GMACKO T3 relay endpoints", () => {
  const story = Story.make({
    name: "gmacko-t3-relay",
    config: { preferredManagedEndpointProvider: "t3_relay" },
  });

  it.effect("keeps both production tunnel names through port changes and replacement", () => {
    const owner = Story.User.ref("user_migration");
    const key = { userId: owner.userId, environmentId: "env-migration" };
    return Story.make({
      name: "gmacko-tunnel-migration",
      config: {
        managedEndpointBaseDomain: "gmacko.com",
        blderTunnelZone: true,
        managedEndpointNamespace: "prod",
        relayIssuer: "https://relay.gmac.io",
      },
    })(
      Story.User.exists(owner),
      Story.do("provision, reconnect, replace and retire a migrated tunnel", ({ ctx }) =>
        ctx.run(
          Effect.gen(function* () {
            const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
            const provision = () => provider.provision({ ...key, origin: ORIGIN });
            const initial = yield* provision();
            const current = new URL(initial.endpoint.httpBaseUrl).hostname;
            expect(current).toMatch(/^prod-[a-f0-9]{16}\.blder\.bot$/u);
            const old = current.replace("blder.bot", "gmacko.com");
            const records = () => Array.from(ctx.cloudflare.dnsRecords.values());
            expect(
              records()
                .map((r) => r.name)
                .sort(),
            ).toEqual([current, old]);
            const tunnelId = initial.runtime.tunnelId!;
            expect(
              yield* provider.reconcileOrigin({
                ...key,
                tunnelId,
                endpoint: initial.endpoint,
                origin: { ...ORIGIN, localHttpPort: 4884 },
              }),
            ).toBe("ready");
            expect(ctx.cloudflare.tunnels.get(tunnelId)?.ingress).toEqual([
              { hostname: current, service: "http://127.0.0.1:4884" },
              { hostname: old, service: "http://127.0.0.1:4884" },
              { service: "http_status:404" },
            ]);
            expect(yield* provider.release({ ...key, markReleased: true })).toBe(true);
            const replacement = yield* provision();
            expect(replacement.runtime.tunnelId).not.toBe(tunnelId);
            expect(records()).toHaveLength(2);
            for (const record of records()) {
              expect(record.content).toBe(`${replacement.runtime.tunnelId}.cfargotunnel.com`);
            }
            expect(yield* provider.deprovision(key)).toBe(true);
            expect(records()).toHaveLength(0);
            ctx.cloudflare.dnsRecords.set("primary-conflict", {
              id: "primary-conflict",
              name: current,
              content: "website.example",
              proxied: true,
            });
            expect(yield* Effect.flip(provision())).toMatchObject({ stage: "ensure-dns-record" });
            expect(ctx.cloudflare.dnsRecords.get("primary-conflict")?.content).toBe(
              "website.example",
            );
            ctx.cloudflare.dnsRecords.delete("primary-conflict");
            ctx.cloudflare.dnsRecords.set("unrelated", {
              id: "unrelated",
              name: old,
              content: "website.example",
              proxied: true,
            });
            expect(yield* Effect.flip(provision())).toMatchObject({ stage: "ensure-dns-record" });
            expect(yield* provider.deprovision(key)).toBe(true);
            expect(records()).toHaveLength(1);
            expect(ctx.cloudflare.dnsRecords.get("unrelated")?.content).toBe("website.example");
          }),
        ),
      ),
    );
  });

  it.effect("serves a T3 relay endpoint without Cloudflare and honours only its own lease", () => {
    const user = Story.User.ref("user_t3");
    const box = Story.Host.ref("env-t3");
    let lease = "";
    return story(
      linkVia(user, box, ["t3_relay", "cloudflare_tunnel"]),
      Story.response("the challenge generation is the connector lease", (res, state) => {
        const { endpointKey, connectorToken, connectorLeaseId } = onlyEndpoint(state);
        lease = connectorLeaseId;
        const hostname = `${endpointKey}-t3r-${Crypto.TEST_NAMESPACE}.${Crypto.TEST_TUNNEL_DOMAIN}`;
        expect(Crypto.decodeBase64UrlJson(state.lastChallenge!.split(".")[1]!)).toMatchObject({
          jti: lease,
        });
        expect(connectorToken).toMatch(/^[A-Za-z0-9_-]{43}$/u);
        expect(res.body).toMatchObject({
          endpoint: {
            httpBaseUrl: `https://${hostname}/`,
            wsBaseUrl: `wss://${hostname}/ws`,
            providerKind: "t3_relay",
            connectorLeaseId: lease,
          },
          endpointRuntime: {
            providerKind: "t3_relay",
            connectorToken,
            connectorLeaseId: lease,
            connectorUrl: `wss://${hostname}/.well-known/t3-relay/connect`,
            originUrl: "http://127.0.0.1:3773",
          },
        });
      }),
      Story.User.checkStatus(user, box),
      Story.ok({ status: "online" }),
      Story.User.connect(user, box),
      Story.ok(),

      release(user, box, () => "lease-old"),
      Story.ok({ ok: false }),
      Story.expect("the newer connector survives", (state) => {
        expect(onlyEndpoint(state).connectorLeaseId).toBe(lease);
      }),
      release(user, box, () => lease),
      Story.ok({ ok: true }),
      Story.expect("the connector is revoked and Cloudflare was never called", ({ ctx }) => {
        expect(ctx.t3Relay.endpoints.size).toBe(0);
        expect(ctx.cloudflare.calls).toEqual([]);
      }),
    );
  });

  it.effect("keeps the Cloudflare tunnel through a T3 canary and revokes superseded leases", () => {
    const user = Story.User.ref("user_canary");
    const box = Story.Host.ref("env-canary");
    let lease = "";
    const remember = Story.expect("the tunnel is retained", (state) => {
      lease = onlyEndpoint(state).connectorLeaseId;
      expect(liveTunnels(state)).toHaveLength(1);
    });
    return story(
      linkVia(user, box, ["cloudflare_tunnel"]),
      Story.advance("1 second"),
      linkVia(user, box, ["t3_relay"]),
      remember,
      release(user, box, () => lease),
      Story.ok({ ok: true }),
      Story.expect("releasing the T3 connector leaves the tunnel", (state) => {
        expect(state.ctx.t3Relay.endpoints.size).toBe(0);
        expect(liveTunnels(state)).toHaveLength(1);
      }),

      Story.advance("1 second"),
      linkVia(user, box, ["t3_relay"]),
      remember,
      Story.advance("1 second"),
      linkVia(user, box, ["cloudflare_tunnel"]),
      Story.expect("switching back revokes the previous lease", ({ ctx }) => {
        expect(ctx.t3Relay.endpoints.size).toBe(0);
        expect(ctx.t3Relay.revocations.at(-1)?.connectorLeaseId).toBe(lease);
      }),
      release(user, box, () => lease),
      Story.ok({ ok: false }),
      Story.expect("a stale T3 host cannot release the tunnel", (state) => {
        expect(liveTunnels(state)).toHaveLength(1);
      }),

      Story.advance("1 second"),
      linkVia(user, box, ["t3_relay"]),
      remember,
      Story.expect("a stale lease cannot deprovision the canary", (state) =>
        Effect.gen(function* () {
          const calls = state.ctx.cloudflare.calls.length;
          const deprovisioned = yield* state.ctx.run(
            ManagedEndpointProvider.ManagedEndpointProvider.use((provider) =>
              provider.deprovision({
                userId: user.userId,
                environmentId: box.id,
                connectorLeaseId: "lease-old",
              }),
            ),
          );
          expect(deprovisioned).toBe(false);
          expect(state.ctx.cloudflare.calls).toHaveLength(calls);
          expect(onlyEndpoint(state).connectorLeaseId).toBe(lease);
        }),
      ),

      // A failed teardown retries with the lease recorded on the revoked link.
      Story.Cloudflare.failTunnelOp("tunnel.delete"),
      Story.User.unlink(user, box),
      Story.status(500),
      Story.Cloudflare.clearFailures(),
      Story.User.unlink(user, box),
      Story.status(200),
      Story.expect("both transports are gone", (state) => {
        const { endpoints, revocations } = state.ctx.t3Relay;
        expect(endpoints.size).toBe(0);
        expect(revocations.slice(-2).map((entry) => entry.connectorLeaseId)).toEqual([
          lease,
          lease,
        ]);
        expect(liveTunnels(state)).toEqual([]);
        expect(state.ctx.cloudflare.dnsRecords.size).toBe(0);
      }),
    );
  });

  it.effect("never tears down a link generation that replaced the one being unlinked", () => {
    const user = Story.User.ref("user_race");
    const box = Story.Host.ref("env-race-unlink");
    // A relink lands between the unlink's first lookup and its revocation.
    const racedUnlink = (label: string) =>
      Story.expect(label, (state) =>
        Effect.gen(function* () {
          const relinkedAt = DateTime.formatIso(yield* DateTime.now);
          const [previous] = yield* Effect.promise(() =>
            state.ctx.db.select().from(RelaySchema.relayEnvironmentLinks),
          );
          const unlinked = yield* state.ctx.run(
            Effect.gen(function* () {
              const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
              return yield* RelayHttpApi.unlinkEnvironmentRecord({
                userId: user.userId,
                environmentId: box.id,
                managedEndpointNamespace: Crypto.TEST_NAMESPACE,
                linkedAt: previous!.createdAt,
              }).pipe(
                Effect.provideService(ManagedEndpointProvider.ManagedEndpointProvider, {
                  ...provider,
                  prepareDeprovision: (input) =>
                    Effect.promise(() =>
                      state.ctx.db
                        .update(RelaySchema.relayEnvironmentLinks)
                        .set({ createdAt: relinkedAt, updatedAt: relinkedAt, revokedAt: null }),
                    ).pipe(Effect.andThen(provider.prepareDeprovision(input))),
                }),
              );
            }),
          );
          expect(unlinked).toBe(false);
          const rows = yield* Effect.promise(() =>
            state.ctx.db.select().from(RelaySchema.relayEnvironmentLinks),
          );
          expect(rows).toMatchObject([{ revokedAt: null, updatedAt: relinkedAt }]);
          onlyEndpoint(state);
          expect(state.ctx.t3Relay.revocations).toEqual([]);
          expect(state.ctx.hookInbox.clearedEndpoints).toEqual([]);
        }),
      );
    return story(
      linkVia(user, box, ["t3_relay"]),
      Story.advance("1 second"),
      racedUnlink("an active link was replaced"),
      Story.do("revoke the link", ({ ctx }) =>
        Effect.promise(() =>
          ctx.db
            .update(RelaySchema.relayEnvironmentLinks)
            .set({ revokedAt: "2026-07-01T12:00:01.000Z" }),
        ),
      ),
      Story.advance("1 second"),
      racedUnlink("a revoked link was relinked"),
    );
  });

  it.effect("cleans T3 connector leases when removals race renewals", () => {
    const user = Story.User.ref("user_removed_renewal");
    const box = Story.Host.ref("env-removed-renewal");
    const challengeRequest = JSON.stringify({
      notificationsEnabled: true,
      liveActivitiesEnabled: true,
      managedTunnelsEnabled: true,
      supportedManagedEndpointProviders: ["t3_relay"],
    });
    return story(
      linkVia(user, box, ["t3_relay"]),
      Story.advance("1 second"),
      Story.expect("a removal during renewal leaves no connector credential", (state) =>
        Effect.gen(function* () {
          const res = yield* state.http("POST", "/v1/client/environment-link-challenges", {
            headers: {
              authorization: `Bearer ${state.ensureUser(user).sessionToken}`,
              "content-type": "application/json",
            },
            body: challengeRequest,
          });
          expect(res.status).toBe(200);
          const proof = yield* Crypto.signLinkProof({
            host: state.ensureHost(box),
            challenge: (res.body as { readonly challenge: string }).challenge,
            nowSeconds: yield* state.nowSeconds,
            endpoint: {
              httpBaseUrl: `https://${box.id}.${Crypto.TEST_TUNNEL_DOMAIN}`,
              wsBaseUrl: `wss://${box.id}.${Crypto.TEST_TUNNEL_DOMAIN}`,
              providerKind: "t3_relay",
            },
          });
          const links = yield* state.ctx.run(EnvironmentLinks.EnvironmentLinks);
          const current = yield* links.getForUser({ userId: user.userId, environmentId: box.id });
          const result = yield* state.ctx.run(
            EnvironmentLinker.EnvironmentLinker.use((linker) =>
              linker.link({
                userId: user.userId,
                request: {
                  proof,
                  notificationsEnabled: true,
                  liveActivitiesEnabled: true,
                  managedTunnelsEnabled: true,
                  managedEndpointProvider: "t3_relay",
                  renewOnly: true,
                },
              }),
            ).pipe(
              Effect.provide(Layer.fresh(EnvironmentLinker.layer)),
              Effect.provideService(EnvironmentLinks.EnvironmentLinks, {
                ...links,
                upsert: () =>
                  links
                    .revokeForUser({
                      userId: user.userId,
                      environmentId: box.id,
                      linkedAt: current!.linkedAt,
                    })
                    .pipe(Effect.orDie, Effect.as(false)),
              }),
              Effect.flip,
            ),
          );
          expect(result).toMatchObject({
            _tag: "EnvironmentLinkProofInvalid",
            reason: "link_removed",
          });
          expect(state.ctx.t3Relay.endpoints.size).toBe(0);
          expect(
            yield* links.getForUser({ userId: user.userId, environmentId: box.id }),
          ).toBeNull();
        }),
      ),
      Story.advance("1 second"),
      linkVia(user, box, ["t3_relay"]),
      Story.expect("unlink captures a renewed connector after reading the old lease", (state) =>
        state.ctx.run(
          Effect.gen(function* () {
            const links = yield* EnvironmentLinks.EnvironmentLinks;
            const endpoint = onlyEndpoint(state);
            const renewedLease = "renewed-before-revocation";
            const unlinked = yield* RelayHttpApi.unlinkEnvironmentRecord({
              userId: user.userId,
              environmentId: box.id,
              managedEndpointNamespace: Crypto.TEST_NAMESPACE,
            }).pipe(
              Effect.provideService(EnvironmentLinks.EnvironmentLinks, {
                ...links,
                revokeForUser: (input) =>
                  Effect.promise(() =>
                    state.ctx.db.update(RelaySchema.relayEnvironmentLinks).set({
                      endpointConnectorLeaseId: renewedLease,
                    }),
                  ).pipe(
                    Effect.andThen(
                      Effect.sync(() =>
                        state.ctx.t3Relay.endpoints.set(endpoint.endpointKey, {
                          connectorToken: endpoint.connectorToken,
                          connectorLeaseId: renewedLease,
                        }),
                      ),
                    ),
                    Effect.andThen(links.revokeForUser(input)),
                  ),
              }),
            );
            expect(unlinked).toBe(true);
            expect(state.ctx.t3Relay.endpoints.size).toBe(0);
            expect(state.ctx.t3Relay.revocations.at(-1)?.connectorLeaseId).toBe(renewedLease);
          }),
        ),
      ),
    );
  });

  it.effect("provisions nothing when the previous connector lease cannot be loaded", () => {
    const user = Story.User.ref("user_lookup");
    const box = Story.Host.ref("env-lookup");
    const rename = (from: string, to: string) =>
      Story.do(`rename ${from}`, ({ ctx }) =>
        Effect.promise(() => ctx.pg.exec(`ALTER TABLE "${from}" RENAME TO "${to}"`)).pipe(
          Effect.asVoid,
        ),
      );
    return story(
      rename("relay_environment_links", "unavailable_links"),
      linkVia(user, box, ["t3_relay"], 500),
      rename("unavailable_links", "relay_environment_links"),
      Story.expect("no endpoint and no link", ({ ctx }) =>
        Effect.gen(function* () {
          expect(ctx.t3Relay.endpoints.size).toBe(0);
          expect(ctx.cloudflare.calls).toEqual([]);
          expect(
            yield* Effect.promise(() => ctx.db.select().from(RelaySchema.relayEnvironmentLinks)),
          ).toEqual([]);
        }),
      ),
    );
  });

  const key = { userId: "user_config", environmentId: "env-config" };
  const provision = (connectorLeaseId?: string) =>
    ManagedEndpointProvider.ManagedEndpointProvider.use((provider) =>
      provider.provision({
        ...key,
        origin: ORIGIN,
        providerKind: "t3_relay",
        ...(connectorLeaseId === undefined ? {} : { connectorLeaseId }),
      }),
    ).pipe(Effect.flip);

  it.effect("reports an unbound edge Worker and a missing lease apart", () =>
    Effect.gen(function* () {
      yield* Story.make({ name: "gmacko-t3-unbound", t3RelayControl: false })(
        Story.expect("endpoint control is missing configuration", ({ ctx }) =>
          Effect.gen(function* () {
            expect(yield* ctx.run(provision("lease-1"))).toMatchObject({
              _tag: "ManagedEndpointProvisioningNotConfigured",
              missingSettings: ["t3RelayEndpointControl"],
            });
          }),
        ),
      );
      yield* story(
        Story.expect("a missing lease is a validation failure", ({ ctx }) =>
          Effect.gen(function* () {
            const error = yield* ctx.run(provision());
            expect(error).toMatchObject({
              _tag: "ManagedEndpointProvisioningFailed",
              stage: "validate-relay-connector-lease",
            });
            expect("cause" in error).toBe(false);
          }),
        ),
      );
    }),
  );

  it.effect("fails a T3 release when the endpoint domain is not configured", () =>
    Story.make({
      name: "gmacko-t3-no-domain",
      config: { managedEndpointBaseDomain: undefined },
    })(
      Story.expect("the missing setting is named", ({ ctx }) =>
        Effect.gen(function* () {
          const error = yield* ctx.run(
            ManagedEndpointProvider.ManagedEndpointProvider.use((provider) =>
              provider.release({ ...key, providerKind: "t3_relay", connectorLeaseId: "lease-1" }),
            ).pipe(Effect.flip),
          );
          expect(error.stage).toBe("revoke-relay-endpoint");
          expect(error.missingSettings).toEqual(["managedEndpointBaseDomain"]);
          expect("cause" in error).toBe(false);
        }),
      ),
    ),
  );
});

const OIDC_ISSUER = "https://id.gmac.io/api/auth";
const OIDC_AUDIENCE = "t3code-gmacko";

/** Signs Nathan ID tokens and serves the matching discovery document and key. */
const makeNathan = Effect.gen(function* () {
  const keyPair = yield* Effect.promise(() =>
    crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]),
  );
  const jwk = yield* Effect.promise(() => crypto.subtle.exportKey("jwk", keyPair.publicKey));
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      OidcJwt.clearOidcJwksCache();
      return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        if (String(input) === `${OIDC_ISSUER}/.well-known/openid-configuration`) {
          return Response.json({ jwks_uri: `${OIDC_ISSUER}/jwks` });
        }
        if (String(input) === `${OIDC_ISSUER}/jwks`) {
          return Response.json({ keys: [{ ...jwk, kid: "key-1", alg: "EdDSA" }] });
        }
        throw new Error(`Unexpected fetch ${String(input)}`);
      });
    }),
    (spy) =>
      Effect.sync(() => {
        spy.mockRestore();
        OidcJwt.clearOidcJwksCache();
      }),
  );
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return {
    user: (userId: string, claims: Record<string, unknown> = {}) =>
      Effect.promise(async () => {
        // The verifier reads the wall clock, so the expiry sits far beyond it.
        const now = 4_000_000_000;
        const data = `${encode({ alg: "EdDSA", typ: "JWT", kid: "key-1" })}.${encode({
          iss: OIDC_ISSUER,
          aud: OIDC_AUDIENCE,
          sub: userId,
          iat: now,
          exp: now + 300,
          ...claims,
        })}`;
        const signature = await crypto.subtle.sign(
          { name: "Ed25519" },
          keyPair.privateKey,
          new TextEncoder().encode(data),
        );
        return Story.User.ref(userId, {
          sessionToken: `${data}.${Buffer.from(signature).toString("base64url")}`,
        });
      }),
  };
});

describe("Spec: GMACKO Nathan sign-in", () => {
  const oidc = { oidcIssuer: OIDC_ISSUER, oidcAudience: OIDC_AUDIENCE };

  it.effect("exchanges only valid Nathan ID tokens for DPoP access tokens", () =>
    Effect.gen(function* () {
      const nathan = yield* makeNathan;
      const alice = yield* nathan.user("nathan-user");
      const box = Story.Host.ref("env-nathan");
      const rejected = [
        yield* nathan.user("wrong-audience", { aud: "clerk" }),
        yield* nathan.user("wrong-issuer", { iss: "https://other.example" }),
        yield* nathan.user("expired", { exp: 1_000_000_000 }),
        // The fake Clerk accepts every session token here, so a 401 proves it was not asked.
        Story.User.ref("clerk-user"),
      ];
      yield* Story.make({ name: "gmacko-nathan-dpop", config: oidc })(
        Story.User.link(alice, box),
        Story.User.exchangeDpop(alice, { jti: "exchange-1" }),
        Story.ok({ token_type: "DPoP" }),
        Story.User.exchangeDpop(alice, { replayLast: true }),
        Story.status(401),
        Story.User.checkStatus(alice, box),
        Story.ok({ status: "online" }),
        ...rejected.flatMap((user) => [
          Story.User.exchangeDpop(user),
          Story.status(401),
          Story.User.listEnvironments(user),
          Story.status(401),
        ]),
      );
      yield* Story.make({
        name: "gmacko-nathan-subject",
        config: { ...oidc, oidcAllowedSubject: "someone-else" },
      })(Story.User.exchangeDpop(alice), Story.status(401));
    }).pipe(Effect.scoped),
  );

  it.effect("never exchanges a Clerk OAuth token for a DPoP access token", () => {
    const user = Story.User.ref("user_oauth");
    return Story.make({ name: "gmacko-clerk-session-only" })(
      Story.User.listEnvironments(user, { auth: "oauth" }),
      Story.ok(),
      Story.do("present the OAuth token as a session", (state) =>
        Effect.sync(() => {
          const { oauthToken, sessionToken } = state.ensureUser(user);
          state.ctx.identity.sessionTokens.delete(sessionToken);
          state.ctx.identity.oauthTokens.set(sessionToken, { sub: user.userId });
          expect(oauthToken).not.toBe(sessionToken);
        }),
      ),
      Story.User.listEnvironments(user),
      Story.ok(),
      Story.User.exchangeDpop(user),
      Story.status(401),
    );
  });

  it.effect(
    "signs in to the portal, keeps its secrets out of traces and ends with the account",
    () =>
      Effect.gen(function* () {
        const nathan = yield* makeNathan;
        const alice = yield* nathan.user("nathan-user");
        const revoked: Array<string | null> = [];
        let callback = "";
        let receipt = "";
        const portal = (body: () => unknown) =>
          Story.do("call the account portal", (state) =>
            state
              .http("POST", "/v1/client/gmacko-portal", {
                headers: {
                  authorization: `Bearer ${state.ensureUser(alice).sessionToken}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify(body()),
              })
              .pipe(Effect.asVoid),
          );
        yield* Story.make({
          name: "gmacko-portal",
          recordSpans: true,
          config: { ...oidc, portalGrantKey: Redacted.make("a1".repeat(32)) },
        })(
          Story.do("serve Nathan and the portal", ({ ctx, startTime }) =>
            Effect.sync(() => {
              ctx.http.hostResponders.set("mcp.gmac.io", () =>
                Effect.succeed(
                  Response.json({
                    jsonrpc: "2.0",
                    id: 1,
                    result: { tools: [{ name: "portal_status", inputSchema: {} }] },
                  }),
                ),
              );
              ctx.http.hostResponders.set("id.gmac.io", ({ url, bodyText }) =>
                Effect.sync(() => {
                  switch (new URL(url).pathname) {
                    case "/mcp-oauth/register":
                      return Response.json({ client_id: "relay-client" }, { status: 201 });
                    case "/mcp-oauth/token":
                      return Response.json({
                        token_type: "Bearer",
                        access_token: "private-access",
                        refresh_token: "private-refresh",
                      });
                    case "/mcp-oauth/grant":
                      return Response.json({
                        active: true,
                        resource: "https://mcp.gmac.io/mcp",
                        sub: alice.userId,
                        principalKind: "agent",
                        grantId: "grant-1",
                        clientId: "relay-client",
                        scopes: ["portal:read", "portal:call", "portal:manage"],
                        exp: startTime / 1_000 + 300,
                      });
                    case "/mcp-oauth/revoke":
                      revoked.push(new URLSearchParams(bodyText).get("token"));
                      return new Response(null, { status: 200 });
                    default:
                      return new Response(null, { status: 404 });
                  }
                }),
              );
            }),
          ),
          portal(() => ({ action: "begin", scheme: "t3code-gmacko" })),
          Story.response("sign-in starts at Nathan", (res) => {
            expect(res.status).toBe(200);
            const url = new URL(
              (res.body as { readonly authorizationUrl: string }).authorizationUrl,
            );
            callback = `/v1/portal/callback?${new URLSearchParams({
              iss: "https://id.gmac.io/mcp-oauth",
              code: "private-code",
              state: url.searchParams.get("state")!,
            }).toString()}`;
          }),
          Story.do("Nathan redirects to the relay", (state) =>
            state.http("GET", callback).pipe(Effect.asVoid),
          ),
          Story.response("the page returns a receipt to the app", (res) => {
            expect(res.status).toBe(200);
            receipt = /t3code-gmacko:\/\/callback\?receipt=([\w-]{43})/u.exec(res.text)![1]!;
          }),
          portal(() => ({ action: "finish", receipt })),
          Story.ok({ version: /^[\w-]{43}$/u }),
          portal(() => ({ action: "status" })),
          Story.ok({ access: "active" }),
          Story.expect("no code, state, receipt or token reaches a span", ({ ctx }) => {
            const recorded = ctx.spans
              .flatMap((span) => [span.name, ...Array.from(span.attributes.values(), String)])
              .join("\n");
            expect(recorded).toContain("/v1/portal/callback");
            expect(recorded).not.toContain("private-");
            expect(recorded).not.toContain(receipt);
            expect(recorded).not.toContain(
              new URLSearchParams(callback.split("?")[1]).get("state"),
            );
          }),

          Story.do("delete the account", ({ ctx }) =>
            ctx
              .run(
                AccountDeletion.AccountDeletion.use((accounts) =>
                  accounts.deleteAccount({ userId: alice.userId }),
                ),
              )
              .pipe(Effect.asVoid),
          ),
          Story.expect("the grant is revoked at Nathan and forgotten", ({ ctx }) =>
            Effect.gen(function* () {
              expect(revoked).toEqual(["private-refresh"]);
              expect(
                yield* Effect.promise(() => ctx.db.select().from(RelaySchema.relayPortalGrants)),
              ).toEqual([]);
            }),
          ),
        );
      }).pipe(Effect.scoped),
  );
});
