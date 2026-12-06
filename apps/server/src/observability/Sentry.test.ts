import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { isAlwaysTracedSpan, start, telemetryConsented } from "./Sentry.ts";

const DSN = "https://public@sentry.invalid/1";

describe("telemetryConsented", () => {
  it.each([
    [{}, true],
    [{ T3CODE_TELEMETRY_ENABLED: "true" }, true],
    [{ T3CODE_TELEMETRY_ENABLED: "false" }, false],
    [{ T3CODE_TELEMETRY_ENABLED: "0" }, false],
    [{ DO_NOT_TRACK: "1" }, false],
    [{ CI: "true" }, false],
    [{ CI: "true", T3CODE_TELEMETRY_ENABLED: "true" }, true],
    // The desktop app has not delivered the login shell's preference yet.
    [{ T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1" }, false],
  ])("%j -> %s", (environment, consented) => {
    assert.strictEqual(telemetryConsented(environment), consented);
  });
});

describe("isAlwaysTracedSpan", () => {
  it.each([
    ["invoke_agent claudeAgent", true],
    ["tools/call t3_thread_read", true],
    ["resources/read", true],
    ["tools/callback", false],
    ["http.server GET", false],
  ])("%s -> %s", (name, traced) => {
    assert.strictEqual(isAlwaysTracedSpan(name), traced);
  });
});

describe("start", () => {
  const started = (
    env: Record<string, string>,
    policy?: Parameters<typeof ManagedPolicy.layerTest>[0],
  ) =>
    start().pipe(
      Effect.map(Option.isSome),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provide(ManagedPolicy.layerTest(policy)),
      Effect.scoped,
    );

  it.effect("stays off without a DSN, with telemetry off, or under a policy that denies it", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* started({}));
      assert.isFalse(yield* started({ T3CODE_SENTRY_SERVER_DSN: "" }));
      assert.isFalse(
        yield* started({ T3CODE_SENTRY_SERVER_DSN: DSN, T3CODE_TELEMETRY_ENABLED: "false" }),
      );
      assert.isFalse(
        yield* started(
          { T3CODE_SENTRY_SERVER_DSN: DSN },
          { schemaVersion: 1, organization: "Example Corp", limits: { telemetry: false } },
        ),
      );
    }),
  );
});
