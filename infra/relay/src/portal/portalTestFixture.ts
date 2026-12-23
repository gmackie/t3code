import { expect } from "@effect/vitest";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import { makePgliteRelayDb } from "../persistence/pgliteTestDb.ts";
import * as PortalGrant from "./PortalGrant.ts";

export const production = {
  signIn: "https://id.gmac.io/api/auth",
  issuer: "https://id.gmac.io/mcp-oauth",
  endpoint: "https://mcp.gmac.io/mcp",
};
export const staging = {
  signIn: "https://nathan-stg.gmac.io/api/auth",
  issuer: "https://nathan-stg.gmac.io/mcp-oauth",
  endpoint: "https://relay-portal-stg.gmac.io/mcp",
};
export const { issuer } = production;
const redirect = "https://relay.test/v1/portal/callback";
const cli = "registered-public-client";
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
export const message = { jsonrpc: "2.0", id: 1, method: "tools/list" };
export const config = {
  relayIssuer: "https://relay.test",
  oidcIssuer: production.signIn,
  oidcAudience: "t3code-gmacko",
  portalGrantKey: Redacted.make("a1".repeat(32)),
} as RelayConfiguration.RelayConfiguration["Service"];

/** The fake upstream answers only the given stage. Any other address fails the test. */
export const portalFixtureFor = Effect.fnUntraced(function* ({
  signIn: oidcIssuer,
  issuer,
  endpoint,
}: typeof production) {
  const { db, layer } = yield* makePgliteRelayDb;
  const requests: string[] = [];
  const calls: unknown[] = [];
  const catalog: { tools: readonly unknown[]; status: unknown } = { tools: [], status: null };
  const refreshes: Array<string | null> = [];
  const revoked: Array<string | null> = [];
  const dispatched: string[] = [];
  const state = { subject: "alice", outage: false, invalid: false, generation: 0, challenge: "" };

  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      const text =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      const form = new URLSearchParams(text);
      requests.push(request.url);
      const respond = (body: unknown, status = 200) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      switch (request.url) {
        case issuer + "/register":
          expect(yield* decodeJson(text).pipe(Effect.orDie)).toMatchObject({
            redirect_uris: [redirect],
            token_endpoint_auth_method: "none",
            grant_types: ["authorization_code", "refresh_token"],
          });
          return respond({ client_id: cli }, 201);
        case issuer + "/token": {
          expect(form.get("resource")).toBe(endpoint);
          expect(form.get("client_id")).toBe(cli);
          if (form.get("grant_type") === "refresh_token") {
            refreshes.push(form.get("refresh_token"));
            if (state.invalid) return respond({ error: "invalid_grant" }, 400);
          } else {
            expect(form.get("code")).toBe("secret-code");
            expect(form.get("redirect_uri")).toBe(redirect);
            const verifier = new TextEncoder().encode(form.get("code_verifier") ?? "");
            const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", verifier));
            expect(Base64Url.encode(new Uint8Array(digest))).toBe(state.challenge);
          }
          state.generation++;
          return respond({
            token_type: "Bearer",
            access_token: "private-access-" + state.generation,
            refresh_token: "private-refresh-" + state.generation,
          });
        }
        case issuer + "/grant":
          expect(form.get("resource")).toBe(endpoint);
          expect(request.headers.authorization).toBe("Bearer private-access-" + state.generation);
          return state.outage
            ? respond({ error: "not available" }, 503)
            : respond({
                active: true,
                resource: endpoint,
                sub: state.subject,
                principalKind: "agent",
                grantId: "grant-1",
                clientId: cli,
                scopes: ["portal:read", "portal:call", "portal:manage"],
                exp: (yield* Clock.currentTimeMillis) / 1000 + 300,
              });
        case issuer + "/revoke":
          expect(form.get("client_id")).toBe(cli);
          revoked.push(form.get("token"));
          if (state.outage) return respond({ error: "offline" }, 503);
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
        case endpoint: {
          const body = yield* decodeJson(text).pipe(Effect.orDie);
          calls.push(body);
          dispatched.push(request.headers.authorization!);
          const call = typeof body === "object" && body && "params" in body;
          if (!call) expect(body).toEqual(message);
          const result = call
            ? { content: [], structuredContent: catalog.status }
            : { tools: catalog.tools };
          return respond({ jsonrpc: "2.0", id: 1, result });
        }
        default:
          return yield* Effect.die("Unexpected request");
      }
    }),
  );
  // PGlite exposes one session. Serialize transactions just as the grant's row lock does in production.
  const lock = yield* Semaphore.make(1);
  const service = (options: RelayConfiguration.RelayConfiguration["Service"], http = client) =>
    Effect.service(PortalGrant.PortalGrant).pipe(
      Effect.provide(
        PortalGrant.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layer,
              RelayConfiguration.layer(options),
              Layer.succeed(HttpClient.HttpClient, http),
              Layer.succeed(RelayDb.RelayTransactions, {
                withTransaction: lock.withPermits(1),
              }),
            ),
          ),
        ),
      ),
    );
  const portal = yield* service({ ...config, oidcIssuer });
  const start = Effect.gen(function* () {
    const url = new URL((yield* portal.begin("alice", "t3code-gmacko")).authorizationUrl);
    expect(url.origin + url.pathname).toBe(issuer + "/authorize");
    expect(url.searchParams.get("redirect_uri")).toBe(redirect);
    expect(url.searchParams.get("scope")).toBe("portal:read portal:call portal:manage");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    state.challenge = url.searchParams.get("code_challenge")!;
    return { iss: issuer, code: "secret-code", state: url.searchParams.get("state")! };
  });
  const signIn = Effect.gen(function* () {
    const { receipt } = yield* portal.callback(yield* start);
    yield* portal.finish("alice", receipt);
    return (yield* portal.status("alice"))!;
  });
  return {
    db,
    state,
    calls,
    catalog,
    requests,
    refreshes,
    revoked,
    dispatched,
    portal,
    service,
    start,
    signIn,
  };
});

export const portalFixture = portalFixtureFor(production);
