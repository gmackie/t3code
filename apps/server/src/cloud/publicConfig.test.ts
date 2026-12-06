import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import {
  agentApprovalAppUrlConfig,
  hostedAppUrlConfig,
  makeCloudCliOAuthConfig,
  makeRelayUrlConfig,
  resolveRelayClientTracingConfig,
} from "./publicConfig.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

it.effect("rejects an insecure runtime relay URL override", () =>
  makeRelayUrlConfig("https://embedded.example.test").pipe(
    provideEnv({ T3CODE_RELAY_URL: "http://runtime.example.test" }),
    Effect.flip,
  ),
);

it.effect("rejects malformed or insecure hosted app URLs", () =>
  Effect.gen(function* () {
    for (const value of [
      "app.t3.codes",
      "http://app.t3.codes",
      "https://app.t3.codes/nested",
      "https://app.t3.codes?alias=true",
    ]) {
      const result = yield* hostedAppUrlConfig.pipe(
        provideEnv({ T3CODE_HOSTED_APP_URL: value }),
        Effect.result,
      );
      assert.isTrue(Result.isFailure(result), value);
    }
  }),
);

it.effect("derives Nathan endpoints from an OIDC issuer", () =>
  Effect.gen(function* () {
    const config = yield* makeCloudCliOAuthConfig().pipe(
      provideEnv({
        T3CODE_OIDC_ISSUER: "https://id.example.test/api/auth",
        T3CODE_OIDC_CLIENT_ID: "t3code-gmacko",
        T3CODE_OIDC_REDIRECT_URI: "https://relay.example.test/oauth/callback",
      }),
    );

    assert.deepEqual(config, {
      tokenEndpoint: "https://id.example.test/api/auth/oauth2/token",
      authorizationEndpoint: "https://id.example.test/api/auth/oauth2/authorize",
      deviceAuthorizationEndpoint: "",
      clientId: "t3code-gmacko",
      loopbackPort: 34338,
      redirectUri: "https://relay.example.test/oauth/callback",
      scopes: ["openid", "profile", "email", "offline_access"],
    });
  }),
);

it.effect("derives direct Clerk OAuth endpoints from statically injected public config", () =>
  Effect.gen(function* () {
    const config = yield* makeCloudCliOAuthConfig({
      clerkPublishableKeyFallback: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
      clerkCliOAuthClientIdFallback: "oauth_client_embedded",
    }).pipe(provideEnv({}));

    assert.deepEqual(config, {
      tokenEndpoint: "https://clerk.example.test/oauth/token",
      deviceAuthorizationEndpoint: "https://clerk.example.test/oauth/device_authorization",
      clientId: "oauth_client_embedded",
      loopbackPort: 34338,
      redirectUri: "http://127.0.0.1:34338/callback",
      scopes: ["openid", "profile", "email", "offline_access"],
    });
  }),
);

it("product opt-out disables relay tracing with either built-in or runtime credentials", () => {
  const fallback = {
    tracesUrl: "https://embedded.example.test/v1/traces",
    tracesDataset: "embedded-dataset",
    tracesToken: "embedded-token",
  };
  const env = {
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_OTEL_SDK_DISABLED: "false",
  };

  assert.equal(resolveRelayClientTracingConfig(env, fallback), null);
  assert.equal(
    resolveRelayClientTracingConfig(
      {
        ...env,
        T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://runtime.example.test/v1/traces",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: "runtime-dataset",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "runtime-token",
      },
      fallback,
    ),
    null,
  );
});

it.effect(
  "disables hosted MCP approval redirect on OIDC builds unless T3CODE_HOSTED_APP_URL is set",
  () =>
    Effect.gen(function* () {
      const oidcWithoutHosted = yield* agentApprovalAppUrlConfig.pipe(
        provideEnv({ T3CODE_OIDC_ISSUER: "https://id.gmac.io/api/auth" }),
      );
      assert.isTrue(Option.isNone(oidcWithoutHosted));

      const oidcWithHosted = yield* agentApprovalAppUrlConfig.pipe(
        provideEnv({
          T3CODE_OIDC_ISSUER: "https://id.gmac.io/api/auth",
          T3CODE_HOSTED_APP_URL: "https://app.gmac.io",
        }),
      );
      assert.deepEqual(oidcWithHosted, Option.some("https://app.gmac.io"));

      const defaultHosted = yield* agentApprovalAppUrlConfig.pipe(provideEnv({}));
      assert.deepEqual(defaultHosted, Option.some("https://app.t3.codes"));
    }),
);
