import * as Cloudflare from "@alchemy.run/cloudflare";
import { describe, expect, it } from "@effect/vitest";
import { RuntimeContext } from "alchemy";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as TestClock from "effect/testing/TestClock";

import {
  gmackoTelemetrySettings,
  relayRouteTemplate,
  withGmackoTelemetry,
} from "./gmackoTelemetry.ts";

const version = "22222222-2222-4222-8222-222222222222";
const env = {
  RELAY_DATAFLARE_TRACES_URL: "https://observe.example.test/otlp/v1/traces",
  RELAY_DATAFLARE_KEY: "dataflare-key",
  RELAY_KVWN_DSN: "https://kvwnpublic@kvwn.example.test/7",
  CF_VERSION_METADATA: { id: version },
};

interface Sent {
  readonly url: string;
  readonly body: string;
  readonly headers: Headers;
  readonly redirect: RequestRedirect | undefined;
}

/** Runs one request and returns its answer, what was exported, and the background task. */
const run = Effect.fnUntraced(function* <E>(
  settings: Record<string, unknown>,
  request: Request,
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E>,
  answer: (sent: Sent) => Promise<Response> = () => Promise.resolve(new Response("{}")),
) {
  const sent: Array<Sent> = [];
  const background: Array<Fiber.Fiber<unknown, unknown>> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const record = {
      url: String(input),
      body: new TextDecoder().decode(init?.body as Uint8Array),
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
    };
    sent.push(record);
    return answer(record);
  };
  const exit = yield* handler.pipe(
    withGmackoTelemetry(gmackoTelemetrySettings(settings)),
    Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(request)),
    Effect.provideService(Cloudflare.Workers.WorkerExecutionContext, {
      waitUntil: (effect: Effect.Effect<void>) =>
        Effect.map(Effect.forkDetach(effect), (fiber) => void background.push(fiber)),
    } as unknown as Cloudflare.Workers.WorkerExecutionContextService),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provideService(RuntimeContext, {} as RuntimeContext["Service"]),
    Effect.exit,
  );
  return { exit, sent, background };
});

const settle = (background: ReadonlyArray<Fiber.Fiber<unknown, unknown>>) =>
  Effect.forEach(background, Fiber.await, { discard: true });

const SECRETS = [
  "endpoint-key-1",
  "hook-1",
  "hook-token-1",
  "query-secret",
  "user-42",
  "sk-live-1",
];
const secretRequest = () =>
  new Request(
    "https://relay.example.test/v1/hooks/endpoint-key-1/hook-1/hook-token-1?code=query-secret",
    {
      method: "POST",
      headers: { authorization: "Bearer sk-live-1", "x-user": "user-42" },
      body: "user-42",
    },
  );

describe("gmacko relay telemetry", () => {
  it("names declared routes and never real paths", () => {
    expect(relayRouteTemplate("/health?token=query-secret")).toBe("/health");
    expect(relayRouteTemplate("/")).toBe("/");
    expect(relayRouteTemplate("/v1/client/environment-links/user-42/tunnel")).toBe(
      "/v1/client/environment-links/:environmentId/tunnel",
    );
    expect(relayRouteTemplate("/V1/Hooks/endpoint-key-1/hook-1/hook-token-1")).toBe(
      "/v1/hooks/:endpointKey/:hookId/:token",
    );
    for (const url of [
      "/v1/hooks/endpoint-key-1/hook-1/x/hook-token-1",
      "/sk-live-1",
      "/%zz/user-42",
    ])
      expect(relayRouteTemplate(url)).toBe("/other");
  });

  it.effect("sends nothing unless its settings are complete", () =>
    Effect.gen(function* () {
      for (const settings of [
        {},
        { CF_VERSION_METADATA: { id: version } },
        { RELAY_DATAFLARE_TRACES_URL: env.RELAY_DATAFLARE_TRACES_URL },
        { ...env, RELAY_DATAFLARE_TRACES_URL: "http://observe.example.test", RELAY_KVWN_DSN: "x" },
      ]) {
        const { exit, sent, background } = yield* run(
          settings,
          secretRequest(),
          Effect.succeed(HttpServerResponse.empty({ status: 500 })),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect([sent, background]).toEqual([[], []]);
      }
    }),
  );

  it.effect("records only the route, status and reason of a failed request", () =>
    Effect.gen(function* () {
      const crash = new TypeError("Bearer sk-live-1 for user-42 at /cb?code=query-secret");
      for (const [handler, type, reason] of [
        [
          Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { code: "internal_error", reason: "persistence_failed", traceId: "user-42" },
              { status: 500 },
            ),
          ),
          "RelayInternalError",
          "persistence_failed",
        ],
        [Effect.die(crash), "TypeError", undefined],
        [Effect.fail({ _tag: "Bad user-42", message: "sk-live-1" }), "UnknownError", undefined],
      ] as const) {
        const { sent, background } = yield* run(env, secretRequest(), handler);
        yield* settle(background);
        expect(sent.map((request) => [request.url, request.redirect])).toEqual([
          ["https://observe.example.test/otlp/v1/traces", "manual"],
          ["https://kvwn.example.test/api/7/envelope/", "manual"],
        ]);
        const [trace, error] = sent;
        for (const { body } of sent)
          for (const secret of SECRETS) expect(body).not.toContain(secret);
        expect(trace?.headers.get("authorization")).toBe("Bearer dataflare-key");
        const span = JSON.parse(trace!.body).resourceSpans[0].scopeSpans[0].spans[0];
        expect(span).toMatchObject({
          name: "POST /v1/hooks/:endpointKey/:hookId/:token",
          kind: 2,
          status: { code: 2 },
        });
        expect(trace?.body).toContain(version);
        const event = JSON.parse(error!.body.split("\n")[2]!);
        expect(event).toMatchObject({
          release: `gmacko-relay@${version}`,
          contexts: { trace: { trace_id: span.traceId } },
          exception: { values: [{ type, value: reason ?? "Unexpected relay failure" }] },
        });
      }
    }),
  );

  it.effect("does not report expected answers as errors", () =>
    Effect.gen(function* () {
      for (const status of [200, 401, 404, 503]) {
        const { sent, background } = yield* run(
          env,
          new Request("https://relay.example.test/health"),
          Effect.succeed(HttpServerResponse.empty({ status })),
        );
        yield* settle(background);
        expect(sent.map((request) => request.url)).toEqual([env.RELAY_DATAFLARE_TRACES_URL]);
      }
    }),
  );

  it.effect("answers before a stuck export and gives up on it", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { exit, background } = yield* run(
        env,
        secretRequest(),
        Effect.succeed(HttpServerResponse.empty({ status: 500 })),
        () => {
          Deferred.doneUnsafe(started, Effect.void);
          return new Promise(() => {});
        },
      );
      expect(Exit.isSuccess(exit) && exit.value.status).toBe(500);
      yield* Deferred.await(started);
      yield* TestClock.adjust("3 seconds");
      yield* settle(background);
    }),
  );

  it.effect("keeps the original answer or failure when exports fail", () =>
    Effect.gen(function* () {
      const offline = () => Promise.reject(new Error("offline"));
      const ok = HttpServerResponse.text("kept");
      const answered = yield* run(env, secretRequest(), Effect.succeed(ok), offline);
      yield* settle(answered.background);
      expect(answered.exit).toEqual(Exit.succeed(ok));
      const failed = yield* run(env, secretRequest(), Effect.fail("original"), offline);
      yield* settle(failed.background);
      expect(failed.exit).toEqual(Exit.fail("original"));
    }),
  );
});
