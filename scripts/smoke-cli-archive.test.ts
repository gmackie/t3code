import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { checkArchiveReadiness } from "./smoke-cli-archive.ts";

const check = (platform: NodeJS.Platform, respond: Effect.Effect<number>) =>
  checkArchiveReadiness(47700).pipe(
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        respond.pipe(
          Effect.map((status) =>
            HttpClientResponse.fromWeb(request, new Response(null, { status })),
          ),
        ),
      ),
    ),
    Effect.forkChild,
  );

it.effect("allows a cold Mac to serve its first page after the listener starts", () =>
  Effect.gen(function* () {
    const server = yield* check(
      "darwin",
      Effect.gen(function* () {
        if ((yield* Clock.currentTimeMillis) < 31_000) return 503;
        yield* Effect.sleep("3 seconds");
        return 200;
      }),
    );
    yield* TestClock.adjust("35 seconds");
    assert.isNull(yield* Fiber.join(server));
  }),
);

it.effect("retries a stalled request but still requires HTTP 200", () =>
  Effect.gen(function* () {
    let attempts = 0;
    const server = yield* check(
      "darwin",
      Effect.suspend(() => (++attempts === 1 ? Effect.never : Effect.succeed(204))),
    );
    yield* TestClock.adjust("60 seconds");
    assert.match((yield* Fiber.join(server)) ?? "", /within 60s .*HTTP 204/);
  }),
);

it.effect("preserves the shorter deadline for unresponsive Linux archives", () =>
  Effect.gen(function* () {
    const server = yield* check("linux", Effect.never);
    yield* TestClock.adjust("30 seconds");
    assert.match((yield* Fiber.join(server)) ?? "", /within 30s .*probe timed out/);
  }),
);
