import { describe, expect, it } from "@effect/vitest";
import { RelayApi } from "@t3tools/contracts/relay";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as AgentActivityPublisher from "../agentActivity/AgentActivityPublisher.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as EnvironmentPublishSignatures from "../environments/EnvironmentPublishSignatures.ts";
import * as HistoryMirrors from "../historyMirror/HistoryMirrors.ts";
import * as HeldHooks from "../hooks/HeldHooks.ts";
import { PortalGrant, PortalGrantError } from "../portal/PortalGrant.ts";
import * as RelayHttpApi from "./Api.ts";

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
          Layer.mock(HistoryMirrors.HistoryMirrors, {}),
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
    expect(
      RelayHttpApi.resolveManagedEndpointReleaseProvider({ persistedProvider: "t3_relay" }),
    ).toBe("t3_relay");
    expect(
      RelayHttpApi.resolveManagedEndpointReleaseProvider({
        persistedProvider: "cloudflare_tunnel",
      }),
    ).toBe("cloudflare_tunnel");
    expect(
      RelayHttpApi.resolveManagedEndpointReleaseProvider({
        persistedProvider: "cloudflare_tunnel",
        connectorLeaseId: "stale-t3-lease",
      }),
    ).toBeNull();
    expect(
      RelayHttpApi.resolveManagedEndpointReleaseProvider({ connectorLeaseId: "orphaned-t3-lease" }),
    ).toBe("t3_relay");
  });
});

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
