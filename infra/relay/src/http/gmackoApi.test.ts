import { describe, expect, it } from "@effect/vitest";
import { RelayApi } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as RelayDb from "../db.ts";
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
