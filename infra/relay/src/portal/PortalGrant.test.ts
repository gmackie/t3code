import { expect, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as TestClock from "effect/testing/TestClock";

import { relayPortalGrants, relayPortalSignIns } from "../persistence/schema.ts";
import {
  config,
  issuer,
  message,
  portalFixture as fixture,
  portalFixtureFor,
  production,
  staging,
} from "./portalTestFixture.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

it.effect("starts OAuth on Workers without following or consuming an upstream redirect", () =>
  Effect.gen(function* () {
    const { service, db } = yield* fixture;
    const http = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer));
    const portal = yield* service(config, http);
    const requests: Request[] = [];
    const redirect = Response.json(
      { client_id: "untrusted" },
      {
        status: 307,
        headers: { location: "https://other.example/register" },
      },
    );
    const begin = portal.begin("alice", "t3code-gmacko").pipe(
      Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        if (request.redirect === "error") {
          return Promise.reject(new TypeError("Workers only accepts follow or manual"));
        }
        return Promise.resolve(
          requests.length === 1
            ? redirect
            : Response.json({ client_id: "registered" }, { status: 201 }),
        );
      }),
    );
    expect((yield* Effect.flip(begin)).reason).toBe("unavailable");
    expect(redirect.bodyUsed).toBe(false);
    expect(yield* Effect.promise(() => db.select().from(relayPortalSignIns))).toEqual([]);
    expect((yield* begin).authorizationUrl).toContain(issuer + "/authorize?");
    expect(requests.map((request) => [request.url, request.redirect])).toEqual([
      [issuer + "/register", "manual"],
      [issuer + "/register", "manual"],
    ]);
  }),
);

it.effect("keeps every credential within the stage of the relay's own sign-in", () =>
  Effect.gen(function* () {
    for (const [stage, other] of [
      [production, staging],
      [staging, production],
    ] as const) {
      const { portal, requests, revoked, signIn, start } = yield* portalFixtureFor(stage);
      expect(portal.endpoint).toBe(stage.endpoint);
      const attempt = yield* start;
      expect((yield* Effect.flip(portal.callback({ ...attempt, iss: other.issuer }))).reason).toBe(
        "denied",
      );
      const version = yield* signIn;
      yield* portal.request("alice", message, version);
      yield* portal.disconnect("alice", version);
      expect(revoked).toEqual(["private-refresh-1"]);
      expect(new Set(requests)).toEqual(
        new Set([
          ...["/register", "/token", "/grant", "/revoke"].map((path) => stage.issuer + path),
          stage.endpoint,
        ]),
      );
    }
  }),
);

it.effect(
  "binds state, PKCE and one-time receipts to the initiating account without storing secrets in the clear",
  () =>
    Effect.gen(function* () {
      const { db, portal, start, requests, service } = yield* fixture;
      for (const oidcIssuer of [
        "https://other.example/api/auth",
        "https://nathan-stg.gmac.io.other.example/api/auth",
        "http://nathan-stg.gmac.io/api/auth",
        staging.issuer,
        "toString",
        "",
      ]) {
        const unsupported = yield* service({ ...config, oidcIssuer });
        expect(unsupported.endpoint).toBeNull();
        expect(yield* unsupported.status("alice")).toBeNull();
        expect((yield* Effect.flip(unsupported.begin("alice", "t3code"))).reason).toBe("denied");
      }
      const attempt = yield* start;
      expect(
        (yield* Effect.flip(portal.callback({ ...attempt, iss: "https://other.example" }))).reason,
      ).toBe("denied");
      const { receipt, scheme } = yield* portal.callback(attempt);
      expect(receipt).toMatch(/^[\w-]{43}$/u);
      expect(scheme).toBe("t3code-gmacko");
      expect((yield* Effect.flip(portal.callback(attempt))).reason).toBe("expired");
      expect((yield* Effect.flip(portal.finish("bob", receipt))).reason).toBe("expired");
      expect(requests).toEqual([issuer + "/register"]);
      const pending = encodeJson(yield* Effect.promise(() => db.select().from(relayPortalSignIns)));
      expect(pending).not.toContain(attempt.code);
      expect(pending).not.toContain(receipt);
      yield* portal.finish("alice", receipt);
      expect((yield* Effect.flip(portal.finish("alice", receipt))).reason).toBe("expired");
      expect(yield* portal.status("bob")).toBeNull();
      const rows = yield* Effect.promise(() => db.select().from(relayPortalGrants));
      expect(encodeJson(rows)).not.toContain("private-");
      expect(rows).toHaveLength(1);
      yield* Effect.promise(() =>
        db.insert(relayPortalGrants).values({ ...rows[0]!, userId: "bob" }),
      );
      expect(
        (yield* Effect.flip(portal.request("bob", message, rows[0]!.version).pipe(Effect.asVoid)))
          .reason,
      ).toBe("unavailable");
    }),
);

it.effect(
  "rejects stale state and mismatched Nathan subjects without overwriting a connected account",
  () =>
    Effect.gen(function* () {
      const { portal, state, start, signIn, revoked } = yield* fixture;
      const stale = yield* start;
      const version = yield* signIn;
      expect((yield* Effect.flip(portal.callback(stale))).reason).toBe("expired");
      const attempt = yield* start;
      yield* TestClock.adjust("11 minutes");
      expect((yield* Effect.flip(portal.callback(attempt))).reason).toBe("expired");
      yield* portal.pruneExpired;
      state.subject = "mallory";
      expect((yield* Effect.flip(signIn)).reason).toBe("denied");
      expect(yield* portal.status("alice")).toBe(version);
      expect(revoked).toEqual(["private-refresh-2"]);
    }),
);

it.effect("discards an unverified replacement and preserves the working sign-in", () =>
  Effect.gen(function* () {
    const { portal, state, signIn, revoked, dispatched } = yield* fixture;
    const version = yield* signIn;
    state.outage = true;
    expect((yield* Effect.flip(signIn)).reason).toBe("unavailable");
    expect(revoked).toEqual(["private-refresh-2"]);
    state.outage = false;
    expect(yield* portal.status("alice")).toBe(version);
    yield* portal.request("alice", message, version);
    expect(dispatched).toEqual(["Bearer private-access-1"]);
  }),
);

it.effect(
  "uses one refresh chain across machines, recovers after grant verification outages and retires invalid grants",
  () =>
    Effect.gen(function* () {
      const { portal, state, signIn, dispatched, refreshes } = yield* fixture;
      const version = yield* signIn;
      const request = portal.request("alice", message, version).pipe(Effect.asVoid);
      yield* request;
      yield* TestClock.adjust("5 minutes");
      yield* Effect.all([request, request], { concurrency: 2 });
      expect(refreshes).toEqual(["private-refresh-1"]);
      expect(dispatched).toEqual([
        "Bearer private-access-1",
        "Bearer private-access-2",
        "Bearer private-access-2",
      ]);
      yield* TestClock.adjust("5 minutes");
      state.outage = true;
      expect((yield* Effect.flip(request)).reason).toBe("unavailable");
      state.outage = false;
      yield* request;
      expect(dispatched.at(-1)).toBe("Bearer private-access-4");
      expect(refreshes).toEqual(["private-refresh-1", "private-refresh-2", "private-refresh-3"]);
      state.invalid = true;
      yield* TestClock.adjust("5 minutes");
      expect((yield* Effect.flip(request)).reason).toBe("expired");
      expect(yield* portal.status("alice")).toBeNull();
    }),
);

it.effect(
  "blocks stale writes after reconnect and revokes the account grant and pending sign-in on deletion",
  () =>
    Effect.gen(function* () {
      const { db, portal, start, signIn, dispatched, revoked } = yield* fixture;
      const first = yield* signIn;
      const second = yield* signIn;
      expect(second).not.toBe(first);
      expect(
        (yield* Effect.flip(portal.request("alice", message, first).pipe(Effect.asVoid))).reason,
      ).toBe("disconnected");
      expect((yield* Effect.flip(portal.disconnect("alice", first))).reason).toBe("disconnected");
      expect(dispatched).toEqual([]);
      yield* portal.disconnect("alice", second);
      expect(yield* portal.status("alice")).toBeNull();
      yield* signIn;
      const pending = yield* start;
      yield* portal.deleteAccount("alice");
      expect(revoked).toEqual(["private-refresh-1", "private-refresh-2", "private-refresh-3"]);
      expect((yield* Effect.flip(portal.callback(pending))).reason).toBe("expired");
      expect(
        yield* Effect.promise(() =>
          db.select().from(relayPortalGrants).where(eq(relayPortalGrants.userId, "alice")),
        ),
      ).toEqual([]);
    }),
);

it.effect(
  "disables a grant immediately and retries an interrupted revocation in the next sweep",
  () =>
    Effect.gen(function* () {
      const { portal, state, signIn, dispatched, revoked } = yield* fixture;
      const version = yield* signIn;
      state.outage = true;
      expect((yield* Effect.flip(portal.disconnect("alice", version))).reason).toBe("unavailable");
      expect(yield* portal.status("alice")).toBeNull();
      expect(
        (yield* Effect.flip(portal.request("alice", message, version).pipe(Effect.asVoid))).reason,
      ).toBe("disconnected");
      expect(dispatched).toEqual([]);
      state.outage = false;
      yield* portal.pruneExpired;
      yield* portal.pruneExpired;
      expect(revoked).toEqual(["private-refresh-1", "private-refresh-1"]);
    }),
);
