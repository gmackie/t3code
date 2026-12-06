import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { flush } from "@sentry/core";
import * as Effect from "effect/Effect";
import * as ErrorReporter from "effect/ErrorReporter";
import * as Tracer from "effect/Tracer";

import { makeLocalFileTracer } from "./observability.ts";
import { makeSentryTracer, sentryDefectReporter } from "./sentryEffect.ts";
import { initSentryTestClient } from "./sentryTesting.ts";

const localFileTracer = makeLocalFileTracer({
  filePath: "unused",
  maxBytes: 1024,
  maxFiles: 1,
  batchWindowMs: 10_000,
  sink: {
    filePath: "unused",
    push: () => {},
    flush: Effect.void,
    flushSync: () => {},
    close: () => Effect.void,
  },
  delegates: [makeSentryTracer()],
});

describe("makeSentryTracer", () => {
  it.effect("mirrors the span tree with names, primitive attributes and status only", () =>
    Effect.gen(function* () {
      const sentry = initSentryTestClient();
      yield* Effect.gen(function* () {
        yield* Effect.logInfo("prompt text that must stay local");
        yield* Effect.fail({ _tag: "ProviderUnavailable", detail: "/Users/ada/secret" }).pipe(
          Effect.withSpan("child"),
          Effect.ignore,
        );
      }).pipe(
        Effect.withSpan("parent", { attributes: { count: 2, payload: { prompt: "secret" } } }),
        Effect.provideService(Tracer.Tracer, yield* localFileTracer),
      );

      const [child, parent] = sentry.spans;
      assert.strictEqual(parent?.name, "parent");
      assert.isTrue(parent?.is_segment);
      assert.strictEqual(parent?.attributes.count, 2);
      assert.notProperty(parent?.attributes, "payload");
      assert.strictEqual(child?.parent_span_id, parent?.span_id);
      assert.strictEqual(child?.status, "error");
      assert.strictEqual(child?.attributes["error.type"], "ProviderUnavailable");
      assert.notInclude(JSON.stringify(sentry.spans), "secret");
      assert.notInclude(JSON.stringify(sentry.spans), "prompt text");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps unsampled spans and traces the root filter skips out of Sentry", () =>
    Effect.gen(function* () {
      const sentry = initSentryTestClient();
      const tracer = makeSentryTracer({ traceRoot: (name) => name !== "untraced" });
      for (const root of [
        Effect.withSpan("quiet", { sampled: false }),
        Effect.withSpan("untraced"),
      ]) {
        yield* Effect.void.pipe(
          Effect.withSpan("child"),
          root,
          Effect.provideService(Tracer.Tracer, tracer),
        );
      }
      assert.deepStrictEqual(sentry.spans, []);
    }),
  );
});

describe("sentryDefectReporter", () => {
  it.effect("reports defects in the span they happened in, and not typed failures", () =>
    Effect.gen(function* () {
      const sentry = initSentryTestClient();
      const tracer = yield* localFileTracer;
      const reported = (effect: Effect.Effect<void, string>) =>
        effect.pipe(
          Effect.withErrorReporting,
          Effect.withSpan("work"),
          Effect.ignoreCause,
          Effect.provideService(Tracer.Tracer, tracer),
          Effect.provide(ErrorReporter.layer([sentryDefectReporter])),
        );
      yield* reported(Effect.fail("expected failure"));
      yield* reported(Effect.die(new Error("boom")));
      yield* Effect.promise(() => flush(1_000));

      assert.deepStrictEqual(
        sentry.errors.map((event) => event.exception?.values?.[0]?.value),
        ["boom"],
      );
      const work = sentry.spans.filter((span) => span.name === "work").at(-1);
      assert.strictEqual(sentry.errors[0]?.contexts?.trace?.span_id, work?.span_id);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
