import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { agentApprovalAppUrlConfig, makeCloudCliOAuthConfig } from "./publicConfig.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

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
