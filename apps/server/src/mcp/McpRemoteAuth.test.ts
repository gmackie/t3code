import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { type McpOAuthSignInEvent } from "@t3tools/contracts/agentTools";
import { type ServerSettings } from "@t3tools/contracts/settings";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as McpRemoteAuth from "./McpRemoteAuth.ts";

const MCP_URL = "https://mcp.example/mcp";
const PROJECT_URL = "https://mcp.example/other";
const ORIGIN = "http://127.0.0.1:3773";
const CALLBACK = `${ORIGIN}${McpRemoteAuth.MCP_OAUTH_CALLBACK_PATH}`;

/** A protected resource plus authorization server, recording what T3 sent. */
const makeProvider = () => {
  const seen = {
    registeredRedirects: [] as string[],
    tokenGrants: [] as URLSearchParams[],
    revoked: [] as string[],
  };
  const control = {
    refreshFails: false,
    unavailable: false,
    rotate: true,
    accessTokenNumber: 0,
    lifetime: 3600,
  };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return json({
        resource:
          url.origin + url.pathname.replace(/^\/\.well-known\/oauth-protected-resource/u, ""),
        authorization_servers: ["https://auth.example"],
      });
    }
    if (url.href === "https://auth.example/.well-known/oauth-authorization-server") {
      return json({
        issuer: "https://auth.example",
        authorization_endpoint: "https://auth.example/authorize",
        token_endpoint: "https://auth.example/token",
        registration_endpoint: "https://auth.example/register",
        revocation_endpoint: "https://auth.example/revoke",
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (url.href === "https://auth.example/register") {
      const metadata = JSON.parse(String(init?.body)) as { redirect_uris: string[] };
      seen.registeredRedirects.push(...metadata.redirect_uris);
      return json({ ...metadata, client_id: `client-${seen.registeredRedirects.length}` }, 201);
    }
    if (url.href === "https://auth.example/token") {
      const form = new URLSearchParams(String(init?.body));
      seen.tokenGrants.push(form);
      if (form.get("grant_type") === "authorization_code" && form.get("code") !== "good-code") {
        return json({ error: "invalid_grant" }, 400);
      }
      if (form.get("grant_type") === "refresh_token" && control.refreshFails) {
        return json({ error: "invalid_grant" }, 400);
      }
      if (form.get("grant_type") === "refresh_token" && control.unavailable) {
        return json({ error: "temporarily_unavailable" }, 503);
      }
      control.accessTokenNumber += 1;
      return json({
        access_token: `at-${control.accessTokenNumber}`,
        ...(control.rotate || form.get("grant_type") === "authorization_code"
          ? { refresh_token: `rt-${control.accessTokenNumber}` }
          : {}),
        expires_in: control.lifetime,
        token_type: "Bearer",
      });
    }
    if (url.href === "https://auth.example/revoke") {
      seen.revoked.push(new URLSearchParams(String(init?.body)).get("token") ?? "");
      return new Response(null, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetch, seen, control };
};

const GITHUB_MCP = "https://api.githubcopilot.com/mcp/readonly";
const GITHUB_ISSUER = "https://github.com/login/oauth";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

const githubProvider = (replies: ReadonlyArray<Record<string, unknown>>) => {
  const provider = makeProvider();
  const polls: URLSearchParams[] = [];
  const deviceForms: URLSearchParams[] = [];
  const fetch = async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    if (url.origin === "https://api.githubcopilot.com") {
      return Response.json({ resource: GITHUB_MCP, authorization_servers: [GITHUB_ISSUER] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server/login/oauth") {
      return Response.json({
        issuer: GITHUB_ISSUER,
        authorization_endpoint: `${GITHUB_ISSUER}/authorize`,
        token_endpoint: `${GITHUB_ISSUER}/access_token`,
        device_authorization_endpoint: "https://github.com/login/device/code",
        grant_types_supported: ["authorization_code", DEVICE_GRANT],
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    const form = new URLSearchParams(String(init?.body));
    if (url.href === "https://github.com/login/device/code") {
      deviceForms.push(form);
      return Response.json({
        device_code: "device-only",
        user_code: "ABCD-EFGH",
        verification_uri: "https://github.com/login/device",
        interval: 5,
        expires_in: 60,
      });
    }
    if (url.href === `${GITHUB_ISSUER}/access_token`) {
      polls.push(form);
      return Response.json(replies[polls.length - 1] ?? { error: "authorization_pending" });
    }
    return provider.fetch(input, init);
  };
  return { ...provider, fetch, polls, deviceForms };
};

const layerMemorySecrets = (
  onRemove?: (name: string) => Effect.Effect<void>,
  seed?: Map<string, Uint8Array>,
) =>
  Layer.sync(ServerSecretStore.ServerSecretStore, () => {
    const values = seed ?? new Map<string, Uint8Array>();
    return ServerSecretStore.ServerSecretStore.of({
      get: (name) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
      set: (name, value) => Effect.sync(() => void values.set(name, value)),
      create: (name, value) => Effect.sync(() => void values.set(name, value)),
      getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
      remove: (name) =>
        Effect.sync(() => void values.delete(name)).pipe(
          Effect.andThen(onRemove?.(name) ?? Effect.void),
        ),
    });
  });

const PROJECT = ProjectId.make("project-1");

/** Test settings whose updates reach `subscribeChanges`, as the real service's do. */
const layerChangingSettings = Layer.effect(
  ServerSettingsService,
  Effect.gen(function* () {
    const settings = yield* ServerSettingsService;
    const changes = yield* PubSub.unbounded<ServerSettings>();
    return ServerSettingsService.of({
      ...settings,
      updateSettings: (patch, authorize) =>
        settings
          .updateSettings(patch, authorize)
          .pipe(Effect.tap((next) => PubSub.publish(changes, next))),
      subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
    });
  }),
);

const layer = (
  provider: Pick<ReturnType<typeof makeProvider>, "fetch">,
  onRemoveSecret?: (name: string) => Effect.Effect<void>,
  stored?: Map<string, Uint8Array>,
  options: Omit<McpRemoteAuth.McpRemoteAuthOptions, "fetch"> = {},
) =>
  Layer.effect(
    McpRemoteAuth.McpRemoteAuth,
    McpRemoteAuth.make({
      fetch: provider.fetch,
      renewInBackground: false,
      refreshRetryDelay: 0,
      ...options,
    }),
  ).pipe(
    Layer.provide(layerMemorySecrets(onRemoveSecret, stored)),
    Layer.provideMerge(
      layerChangingSettings.pipe(
        Layer.provide(
          ServerSettingsService.layerTest({
            mcpServers: {
              linear: {
                enabled: true,
                transport: {
                  type: "http",
                  url: MCP_URL,
                  headers: [],
                  auth: { type: "oauth", scopes: [] },
                },
              },
              plain: {
                enabled: true,
                transport: { type: "http", url: "https://plain.example", headers: [] },
              },
            },
            projectSettingsOverrides: {
              [PROJECT]: {
                mcpServers: {
                  linear: {
                    enabled: true,
                    transport: {
                      type: "http",
                      url: PROJECT_URL,
                      headers: [],
                      auth: { type: "oauth", scopes: [] },
                    },
                  },
                },
              },
            },
          }),
        ),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

/** Starts a sign-in and returns the authorize URL plus the rest of the stream. */
const startSignIn = (projectId?: typeof PROJECT) =>
  Effect.gen(function* () {
    const remoteAuth = yield* McpRemoteAuth.McpRemoteAuth;
    const events = yield* Queue.unbounded<McpOAuthSignInEvent>();
    const fiber = yield* remoteAuth
      .signIn({ server: "linear", callbackOrigin: ORIGIN, ...(projectId ? { projectId } : {}) })
      .pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkChild({ startImmediately: true }),
      );
    const first = yield* Queue.take(events);
    assert.equal(first.type, "authorize");
    const authorizationUrl = new URL(first.type === "authorize" ? first.authorizationUrl : "");
    return { authorizationUrl, events, fiber, remoteAuth };
  });

const signedIn = Effect.gen(function* () {
  const { authorizationUrl, events, fiber, remoteAuth } = yield* startSignIn();
  const server = yield* remoteAuth.complete(
    new URLSearchParams({
      code: "good-code",
      state: authorizationUrl.searchParams.get("state")!,
      iss: "https://auth.example",
    }),
  );
  assert.equal(server, "linear");
  assert.equal((yield* Queue.take(events)).type, "connected");
  yield* Fiber.join(fiber);
  return remoteAuth;
});

it.effect("signs in with discovery, registration and PKCE, then hands out the token", () => {
  const provider = makeProvider();
  return Effect.gen(function* () {
    const remoteAuth = yield* McpRemoteAuth.McpRemoteAuth;
    assert.deepEqual(yield* remoteAuth.status({}), { linear: { status: "signed-out" } });

    const { authorizationUrl, events, fiber } = yield* startSignIn();
    assert.equal(
      authorizationUrl.origin + authorizationUrl.pathname,
      "https://auth.example/authorize",
    );
    assert.equal(authorizationUrl.searchParams.get("redirect_uri"), CALLBACK);
    assert.equal(authorizationUrl.searchParams.get("client_id"), "client-1");
    assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorizationUrl.searchParams.get("resource"), MCP_URL);
    assert.deepEqual(provider.seen.registeredRedirects, [CALLBACK]);

    yield* remoteAuth.complete(
      new URLSearchParams({
        code: "good-code",
        iss: "https://auth.example",
        state: authorizationUrl.searchParams.get("state")!,
      }),
    );
    assert.equal((yield* Queue.take(events)).type, "connected");
    yield* Fiber.join(fiber);

    const exchange = provider.seen.tokenGrants[0]!;
    assert.equal(exchange.get("grant_type"), "authorization_code");
    assert.isAbove(exchange.get("code_verifier")?.length ?? 0, 42);
    assert.deepEqual(yield* remoteAuth.status({}), {
      linear: { status: "connected", expiresAt: 3_600_000 },
    });
    const server = yield* remoteAuth.resolveServer("linear", null);
    assert.equal((yield* remoteAuth.accessToken(server)).accessToken, "at-1");
  }).pipe(Effect.provide(layer(provider)));
});

it.effect("recovers from an unavailable issuer without signing in again", () => {
  const provider = makeProvider();
  return Effect.gen(function* () {
    const remoteAuth = yield* signedIn;
    const server = yield* remoteAuth.resolveServer("linear", null);
    yield* TestClock.adjust("1 hour");
    provider.control.unavailable = true;
    const unavailable = yield* Effect.flip(remoteAuth.accessToken(server));
    assert.equal(unavailable._tag, "McpTokenRefreshUnavailable");
    assert.equal((yield* remoteAuth.status({})).linear?.status, "connected");
    provider.control.unavailable = false;
    provider.control.rotate = false;
    assert.equal((yield* remoteAuth.accessToken(server)).accessToken, "at-2");
    yield* TestClock.adjust("1 hour");
    assert.equal((yield* remoteAuth.accessToken(server)).accessToken, "at-3");
    assert.deepEqual(
      provider.seen.tokenGrants.slice(1).map((form) => form.get("refresh_token")),
      // The unavailable refresh is retried once before giving up.
      ["rt-1", "rt-1", "rt-1", "rt-1"],
    );
  }).pipe(Effect.provide(layer(provider)));
});

it.effect("recovers an existing renewable grant that an older T3 marked needs-auth", () => {
  const provider = makeProvider();
  const stored = new Map<string, Uint8Array>();
  return Effect.gen(function* () {
    const remoteAuth = yield* signedIn;
    const [key, bytes] = [...stored][0]!;
    const record = JSON.parse(new TextDecoder().decode(bytes));
    delete record.grantConfig;
    delete record.grantClientId;
    delete record.grantId;
    stored.set(key, new TextEncoder().encode(JSON.stringify({ ...record, needsAuth: true })));
    yield* TestClock.adjust("2 hours");
    assert.deepEqual((yield* remoteAuth.status({})).linear, {
      status: "connected",
      expiresAt: 3_600_000,
    });
    assert.equal(provider.seen.tokenGrants.length, 1);
    const server = yield* remoteAuth.resolveServer("linear", null);
    assert.equal((yield* remoteAuth.accessToken(server)).accessToken, "at-2");
    assert.equal((yield* remoteAuth.status({})).linear?.status, "connected");
  }).pipe(Effect.provide(layer(provider, undefined, stored)));
});

it.effect("requires consent when a flagged legacy grant cannot be renewed", () => {
  const provider = makeProvider();
  const stored = new Map<string, Uint8Array>();
  return Effect.gen(function* () {
    const remoteAuth = yield* signedIn;
    const server = yield* remoteAuth.resolveServer("linear", null);
    const [key, bytes] = [...stored][0]!;
    const record = JSON.parse(new TextDecoder().decode(bytes));
    delete record.grantConfig;
    delete record.grantClientId;
    for (const missing of [
      { clients: {} },
      { redirectUrl: undefined },
      { tokens: { ...record.tokens, refresh_token: undefined } },
    ]) {
      stored.set(
        key,
        new TextEncoder().encode(JSON.stringify({ ...record, ...missing, needsAuth: true })),
      );
      assert.equal((yield* remoteAuth.status({})).linear?.status, "needs-auth");
      assert.isTrue(Result.isFailure(yield* Effect.result(remoteAuth.accessToken(server))));
    }
    assert.equal(provider.seen.tokenGrants.length, 1);
  }).pipe(Effect.provide(layer(provider, undefined, stored)));
});

it.effect("saves the rotated token when its requesting tool call is cancelled", () => {
  const provider = makeProvider();
  const rotated = Promise.withResolvers<void>();
  const deliver = Promise.withResolvers<void>();
  const delayed = {
    ...provider,
    fetch: async (url: string | URL, init?: RequestInit) => {
      const response = await provider.fetch(url, init);
      if (new URLSearchParams(String(init?.body)).get("grant_type") === "refresh_token") {
        rotated.resolve();
        await deliver.promise;
      }
      return response;
    },
  };
  return Effect.gen(function* () {
    const auth = yield* signedIn;
    const server = yield* auth.resolveServer("linear", null);
    yield* TestClock.adjust("2 hours");
    const request = yield* auth
      .accessToken(server)
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Effect.promise(() => rotated.promise);
    const cancellation = yield* Fiber.interrupt(request).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    deliver.resolve();
    yield* Fiber.join(cancellation);
    yield* TestClock.adjust("2 hours");
    yield* auth.accessToken(server);
    assert.deepEqual(
      provider.seen.tokenGrants.slice(1).map((form) => form.get("refresh_token")),
      ["rt-1", "rt-2"],
    );
  }).pipe(Effect.provide(layer(delayed)));
});

it.effect("shares a rotated token across concurrent expired requests and late 401s", () => {
  const provider = makeProvider();
  provider.control.lifetime = 30;
  return Effect.gen(function* () {
    const remoteAuth = yield* signedIn;
    const server = yield* remoteAuth.resolveServer("linear", null);
    const original = yield* remoteAuth.accessToken(server);
    yield* TestClock.adjust("1 hour");
    const tokens = yield* Effect.all(
      [
        remoteAuth.accessToken(server),
        remoteAuth.accessToken(server),
        remoteAuth.accessToken(server),
      ],
      { concurrency: "unbounded" },
    );
    assert.deepEqual(
      tokens.map((credential) => credential.accessToken),
      ["at-2", "at-2", "at-2"],
    );
    assert.equal((yield* remoteAuth.refresh(server, original)).accessToken, "at-2");
    assert.equal(provider.seen.tokenGrants.length, 2);
    assert.equal((yield* remoteAuth.refresh(server, tokens[0])).accessToken, "at-3");
    assert.equal(provider.seen.tokenGrants.at(-1)?.get("refresh_token"), "rt-2");
  }).pipe(Effect.provide(layer(provider)));
});

it.effect("refreshes near expiry and marks the sign-in needs-auth when refresh is refused", () => {
  const provider = makeProvider();
  return Effect.gen(function* () {
    const remoteAuth = yield* signedIn;
    const server = yield* remoteAuth.resolveServer("linear", null);

    yield* TestClock.adjust("3570 seconds");
    assert.equal((yield* remoteAuth.accessToken(server)).accessToken, "at-2");
    assert.equal(provider.seen.tokenGrants.at(-1)?.get("refresh_token"), "rt-1");

    provider.control.refreshFails = true;
    const refused = yield* Effect.result(remoteAuth.refresh(server));
    assert.isTrue(Result.isFailure(refused));
    assert.deepEqual(yield* remoteAuth.status({}), { linear: { status: "needs-auth" } });
    assert.isTrue(Result.isFailure(yield* Effect.result(remoteAuth.accessToken(server))));
  }).pipe(Effect.provide(layer(provider)));
});

it.effect(
  "keeps the current sign-in while a new one is abandoned, and signs out with revocation",
  () => {
    const provider = makeProvider();
    return Effect.gen(function* () {
      const remoteAuth = yield* signedIn;
      const { fiber } = yield* startSignIn();
      yield* Fiber.interrupt(fiber);
      assert.equal((yield* remoteAuth.status({})).linear?.status, "connected");

      yield* remoteAuth.signOut({ server: "linear" });
      assert.deepEqual(provider.seen.revoked, ["rt-1"]);
      assert.deepEqual(yield* remoteAuth.status({}), { linear: { status: "signed-out" } });
    }).pipe(Effect.provide(layer(provider)));
  },
);

it.effect("binds browser consent to the requested scopes and public client", () => {
  const provider = makeProvider();
  return Effect.gen(function* () {
    const settings = yield* ServerSettingsService;
    const auth = yield* McpRemoteAuth.McpRemoteAuth;
    const original = yield* auth.resolveServer("linear", null);
    const configure = (scopes: readonly string[], clientId = "portal") =>
      settings.updateSettings({
        mcpServers: {
          linear: {
            enabled: true,
            transport: { ...original.transport, auth: { type: "oauth", clientId, scopes } },
          },
        },
      });
    yield* configure(["portal:read", "portal:manage"]);
    yield* signedIn;
    yield* configure(["portal:manage", "portal:read", "portal:read"]);
    assert.equal((yield* auth.status({})).linear?.status, "connected");
    const pending = yield* startSignIn();
    yield* configure(["portal:read"]);
    assert.equal((yield* auth.status({})).linear?.status, "needs-auth");
    const restricted = yield* auth.resolveServer("linear", null);
    assert.isTrue(yield* Effect.isFailure(auth.accessToken(restricted)));
    assert.isTrue(yield* Effect.isFailure(auth.refresh(restricted)));
    const callback = new URLSearchParams({
      state: pending.authorizationUrl.searchParams.get("state")!,
      code: "good-code",
      iss: "https://auth.example",
    });
    assert.isTrue(yield* Effect.isFailure(auth.complete(callback)));
    assert.isTrue(yield* Effect.isFailure(Fiber.join(pending.fiber)));
    assert.lengthOf(provider.seen.tokenGrants, 1);
    yield* signedIn;
    yield* configure(["portal:read"], "another-client");
    assert.equal((yield* auth.status({})).linear?.status, "needs-auth");
    assert.isTrue(
      yield* Effect.isFailure(auth.accessToken(yield* auth.resolveServer("linear", null))),
    );
  }).pipe(Effect.provide(layer(provider)));
});

it.effect("keeps refreshing the original grant until consent for expanded scopes completes", () => {
  const provider = makeProvider();
  return Effect.gen(function* () {
    const remoteAuth = yield* signedIn;
    const original = yield* remoteAuth.resolveServer("linear", null);
    const outstanding = yield* remoteAuth.accessToken(original);
    const settings = yield* ServerSettingsService;
    yield* settings.updateSettings({
      mcpServers: {
        linear: {
          enabled: true,
          transport: {
            ...original.transport,
            auth: { type: "oauth", scopes: ["openid", "offline_access"] },
          },
        },
      },
    });
    const { authorizationUrl, fiber } = yield* startSignIn();
    assert.equal(authorizationUrl.searchParams.get("client_id"), "client-2");
    assert.equal(authorizationUrl.searchParams.get("scope"), "openid offline_access");
    yield* TestClock.adjust("2 minutes");
    assert.equal((yield* remoteAuth.refresh(original, outstanding)).accessToken, "at-2");
    const renewal = provider.seen.tokenGrants.at(-1)!;
    assert.equal(renewal.get("client_id"), "client-1");
    assert.equal(renewal.get("resource"), MCP_URL);
    yield* remoteAuth.complete(
      new URLSearchParams({
        state: authorizationUrl.searchParams.get("state")!,
        code: "good-code",
        iss: "https://auth.example",
      }),
    );
    yield* Fiber.join(fiber);
    assert.equal(provider.seen.tokenGrants.at(-1)?.get("client_id"), "client-2");
    const updated = yield* remoteAuth.resolveServer("linear", null);
    const count = provider.seen.tokenGrants.length;
    assert.isTrue(Result.isFailure(yield* Effect.result(remoteAuth.refresh(updated, outstanding))));
    assert.equal(provider.seen.tokenGrants.length, count);
    assert.equal((yield* remoteAuth.refresh(updated)).accessToken, "at-4");
    assert.equal(provider.seen.tokenGrants.at(-1)?.get("client_id"), "client-2");

    yield* settings.updateSettings({
      mcpServers: { linear: { enabled: true, transport: original.transport } },
    });
    assert.equal((yield* remoteAuth.status({})).linear?.status, "needs-auth");
    yield* signedIn;
    assert.equal(provider.seen.tokenGrants.at(-1)?.get("client_id"), "client-3");
  }).pipe(Effect.provide(layer(provider)));
});

it.effect(
  "refreshes legacy pinned grants with the configured client before a stale registration",
  () => {
    const provider = makeProvider();
    const stored = new Map<string, Uint8Array>();
    return Effect.gen(function* () {
      const auth = yield* signedIn;
      const server = yield* auth.resolveServer("linear", null);
      const [key, bytes] = [...stored][0]!;
      const old = JSON.parse(new TextDecoder().decode(bytes));
      delete old.grantConfig;
      delete old.grantClientId;
      stored.set(key, new TextEncoder().encode(JSON.stringify(old)));
      const pinned = {
        ...server,
        transport: {
          ...server.transport,
          auth: { ...server.transport.auth, clientId: "pinned-client" },
        },
      };
      assert.equal((yield* auth.refresh(pinned)).accessToken, "at-2");
      assert.equal(provider.seen.tokenGrants.at(-1)?.get("client_id"), "pinned-client");
    }).pipe(Effect.provide(layer(provider, undefined, stored)));
  },
);

it.effect("refresh and sign-out remain available during replacement client registration", () => {
  const provider = makeProvider();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let delayRegistration = false;
  const delayed = {
    ...provider,
    fetch: async (url: string | URL, init?: RequestInit) => {
      if (delayRegistration && String(url) === "https://auth.example/register") {
        started.resolve();
        await finish.promise;
      }
      return provider.fetch(url, init);
    },
  };
  return Effect.gen(function* () {
    const auth = yield* signedIn;
    const server = yield* auth.resolveServer("linear", null);
    delayRegistration = true;
    const signin = yield* auth
      .signIn({ server: "linear", callbackOrigin: "http://localhost:3773" })
      .pipe(Stream.runDrain, Effect.forkChild({ startImmediately: true }));
    yield* Effect.promise(() => started.promise);
    assert.equal((yield* auth.refresh(server)).accessToken, "at-2");
    yield* auth.signOut({ server: "linear" });
    finish.resolve();
    assert.isTrue(Result.isFailure(yield* Effect.result(Fiber.join(signin))));
    assert.equal((yield* auth.status({})).linear?.status, "signed-out");
  }).pipe(Effect.ensuring(Effect.sync(() => finish.resolve())), Effect.provide(layer(delayed)));
});

it.effect("sign-out cancels pending browser consent for the same grant", () => {
  const provider = makeProvider();
  return Effect.gen(function* () {
    const remoteAuth = yield* signedIn;
    const { authorizationUrl, fiber } = yield* startSignIn();
    yield* remoteAuth.signOut({ server: "linear" });
    const result = yield* Effect.result(
      remoteAuth.complete(
        new URLSearchParams({
          state: authorizationUrl.searchParams.get("state")!,
          code: "good-code",
          iss: "https://auth.example",
        }),
      ),
    );
    assert.isTrue(Result.isFailure(result));
    yield* Fiber.interrupt(fiber);
    assert.deepEqual(yield* remoteAuth.status({}), { linear: { status: "signed-out" } });
  }).pipe(Effect.provide(layer(provider)));
});

it.effect("signs in separately for a project override that points elsewhere", () => {
  const provider = makeProvider();
  return Effect.gen(function* () {
    yield* signedIn;
    const remoteAuth = yield* McpRemoteAuth.McpRemoteAuth;
    assert.deepEqual(yield* remoteAuth.status({ projectId: PROJECT }), {
      linear: { status: "signed-out" },
    });
    const denied = yield* Effect.flip(
      remoteAuth.resolveServer("linear", PROJECT, { mcpServers: { linear: false } }),
    );
    assert.equal(denied._tag, "McpOAuthError");
    const { authorizationUrl, fiber } = yield* startSignIn(PROJECT);
    assert.equal(authorizationUrl.searchParams.get("resource"), PROJECT_URL);
    yield* Fiber.interrupt(fiber);
  }).pipe(Effect.provide(layer(provider)));
});

it.effect("rejects a code returned with a wrong or missing issuer", () => {
  const provider = makeProvider();
  return Effect.gen(function* () {
    for (const iss of ["https://evil.example", null]) {
      const { authorizationUrl, fiber, remoteAuth } = yield* startSignIn();
      const query = new URLSearchParams({
        code: "good-code",
        state: authorizationUrl.searchParams.get("state")!,
      });
      if (iss !== null) query.set("iss", iss);
      assert.isTrue(Result.isFailure(yield* Effect.result(remoteAuth.complete(query))));
      assert.isTrue(Result.isFailure(yield* Effect.result(Fiber.join(fiber))));
    }
    assert.isFalse(provider.seen.tokenGrants.some((grant) => grant.get("code") === "good-code"));
  }).pipe(Effect.provide(layer(provider)));
});

it.effect("rejects an unknown state and a declined sign-in without connecting", () => {
  const provider = makeProvider();
  return Effect.gen(function* () {
    const { authorizationUrl, fiber, remoteAuth } = yield* startSignIn();
    const unknown = yield* Effect.result(
      remoteAuth.complete(new URLSearchParams({ state: "nope" })),
    );
    assert.isTrue(Result.isFailure(unknown));

    const declined = yield* Effect.result(
      remoteAuth.complete(
        new URLSearchParams({
          state: authorizationUrl.searchParams.get("state")!,
          error: "access_denied",
        }),
      ),
    );
    assert.isTrue(Result.isFailure(declined));
    assert.isTrue(Result.isFailure(yield* Effect.result(Fiber.join(fiber))));
    assert.deepEqual(yield* remoteAuth.status({}), { linear: { status: "signed-out" } });
  }).pipe(Effect.provide(layer(provider)));
});

it.effect("revokes and forgets a sign-in once its server is removed from Tools", () => {
  const provider = makeProvider();
  return Effect.gen(function* () {
    const forgotten = yield* Deferred.make<string>();
    return yield* Effect.gen(function* () {
      const remoteAuth = yield* signedIn;
      const settings = yield* ServerSettingsService;
      // The project override keeps its own `linear` (another URL), so only this sign-in goes.
      yield* settings.updateSettings({ mcpServers: { linear: null } });
      assert.match(yield* Deferred.await(forgotten), /^mcp-oauth-/);
      assert.deepEqual(provider.seen.revoked, ["rt-1"]);
      // Adding the same server back starts signed out instead of reusing the old grant.
      yield* settings.updateSettings({
        mcpServers: {
          linear: {
            enabled: true,
            transport: {
              type: "http",
              url: MCP_URL,
              headers: [],
              auth: { type: "oauth", scopes: [] },
            },
          },
        },
      });
      assert.deepEqual(yield* remoteAuth.status({}), { linear: { status: "signed-out" } });
    }).pipe(
      Effect.provide(
        layer(provider, (name) => Deferred.succeed(forgotten, name).pipe(Effect.asVoid)),
      ),
    );
  });
});

const configureGitHub = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  yield* settings.updateSettings({
    mcpServers: {
      github: {
        enabled: true,
        transport: {
          type: "http",
          url: GITHUB_MCP,
          headers: [],
          auth: { type: "oauth", clientId: "owners-public-client-id", scopes: ["repo"] },
        },
      },
    },
  });
  return yield* McpRemoteAuth.McpRemoteAuth;
});

it.effect("streams the GitHub user code and keeps its device credential on the environment", () => {
  const provider = githubProvider([]);
  return Effect.gen(function* () {
    const remoteAuth = yield* configureGitHub;
    const prompt = yield* remoteAuth
      .signIn({ server: "github", callbackOrigin: ORIGIN })
      .pipe(Stream.runHead);
    assert.deepEqual(Option.getOrNull(prompt), {
      type: "authorize",
      authorizationUrl: "https://github.com/login/device",
      userCode: "ABCD-EFGH",
    });
    assert.equal(provider.deviceForms[0]?.get("client_id"), "owners-public-client-id");
    assert.equal(provider.deviceForms[0]?.get("scope"), "repo");
    assert.equal(provider.deviceForms[0]?.get("resource"), GITHUB_MCP);
    yield* TestClock.adjust("70 seconds");
    assert.lengthOf(provider.polls, 0);
    assert.deepEqual((yield* remoteAuth.status({})).github, { status: "signed-out" });
  }).pipe(Effect.provide(layer(provider)));
});

it.effect("honors GitHub pending and slow-down responses before saving a device grant", () => {
  const provider = githubProvider([
    { error: "authorization_pending" },
    { error: "slow_down" },
    { access_token: "test-only", token_type: "bearer" },
  ]);
  return Effect.gen(function* () {
    const remoteAuth = yield* configureGitHub;
    const events = yield* Queue.unbounded<McpOAuthSignInEvent>();
    const attempt = yield* remoteAuth.signIn({ server: "github", callbackOrigin: ORIGIN }).pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkChild({ startImmediately: true }),
    );
    assert.equal((yield* Queue.take(events)).type, "authorize");
    yield* TestClock.adjust("5 seconds");
    yield* TestClock.adjust("5 seconds");
    yield* TestClock.adjust("9 seconds");
    assert.lengthOf(provider.polls, 2);
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(attempt);
    assert.deepEqual(yield* Queue.take(events), { type: "connected" });
    assert.equal(provider.polls[2]?.get("device_code"), "device-only");
    assert.equal(provider.polls[2]?.get("grant_type"), DEVICE_GRANT);
    assert.equal(provider.polls[2]?.get("resource"), GITHUB_MCP);
    assert.isFalse(provider.polls[2]!.has("client_secret"));
    const server = yield* remoteAuth.resolveServer("github", null);
    assert.equal((yield* remoteAuth.accessToken(server)).accessToken, "test-only");
    assert.isTrue(Result.isFailure(yield* Effect.result(remoteAuth.refresh(server))));
    assert.deepEqual((yield* remoteAuth.status({})).github, { status: "needs-auth" });
    yield* remoteAuth.signOut({ server: "github" });
    assert.deepEqual((yield* remoteAuth.status({})).github, { status: "signed-out" });
  }).pipe(Effect.provide(layer(provider)));
});

it.effect("ends a pending GitHub device sign-in as soon as the user signs out", () => {
  const provider = githubProvider([{ access_token: "too-late", token_type: "bearer" }]);
  return Effect.gen(function* () {
    const remoteAuth = yield* configureGitHub;
    const prompt = yield* Deferred.make<void>();
    const attempt = yield* remoteAuth.signIn({ server: "github", callbackOrigin: ORIGIN }).pipe(
      Stream.runForEach(() => Deferred.succeed(prompt, undefined)),
      Effect.result,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.await(prompt);
    yield* remoteAuth.signOut({ server: "github" });
    yield* TestClock.adjust("5 seconds");
    assert.isTrue(Result.isFailure(yield* Fiber.join(attempt)));
    assert.lengthOf(provider.polls, 0);
    assert.deepEqual((yield* remoteAuth.status({})).github, { status: "signed-out" });
  }).pipe(Effect.provide(layer(provider)));
});

it.effect("keeps GitHub signed out when the owner declines the device prompt", () => {
  const provider = githubProvider([{ error: "access_denied" }]);
  return Effect.gen(function* () {
    const remoteAuth = yield* configureGitHub;
    const prompt = yield* Deferred.make<void>();
    const attempt = yield* remoteAuth.signIn({ server: "github", callbackOrigin: ORIGIN }).pipe(
      Stream.runForEach(() => Deferred.succeed(prompt, undefined)),
      Effect.result,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.await(prompt);
    yield* TestClock.adjust("5 seconds");
    const result = yield* Fiber.join(attempt);
    assert.isTrue(Result.isFailure(result));
    assert.include(Result.getFailure(result).pipe(Option.getOrThrow).message, "declined");
    assert.deepEqual((yield* remoteAuth.status({})).github, { status: "signed-out" });
  }).pipe(Effect.provide(layer(provider)));
});

it.effect(
  "requires new consent after a hosted GitHub connection changes its requested access",
  () => {
    const provider = githubProvider([
      { access_token: "before-scope-change", token_type: "bearer" },
    ]);
    return Effect.gen(function* () {
      const remoteAuth = yield* configureGitHub;
      const prompt = yield* Deferred.make<void>();
      const attempt = yield* remoteAuth.signIn({ server: "github", callbackOrigin: ORIGIN }).pipe(
        Stream.runForEach(() => Deferred.succeed(prompt, undefined)),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.await(prompt);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(attempt);
      const old = yield* remoteAuth.resolveServer("github", null);
      const settings = yield* ServerSettingsService;
      yield* settings.updateSettings({
        mcpServers: {
          github: {
            enabled: true,
            transport: { ...old.transport, auth: { ...old.transport.auth, scopes: [] } },
          },
        },
      });
      const restricted = yield* remoteAuth.resolveServer("github", null);
      assert.deepEqual((yield* remoteAuth.status({})).github, { status: "needs-auth" });
      assert.isTrue(Result.isFailure(yield* Effect.result(remoteAuth.accessToken(restricted))));
    }).pipe(Effect.provide(layer(provider)));
  },
);

it.effect("expires the GitHub grant from issuance even when the client holds the prompt", () => {
  const provider = githubProvider([{ access_token: "too-late", token_type: "bearer" }]);
  return Effect.gen(function* () {
    const remoteAuth = yield* configureGitHub;
    const shown = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const attempt = yield* remoteAuth.signIn({ server: "github", callbackOrigin: ORIGIN }).pipe(
      Stream.runForEach((event) =>
        event.type === "authorize"
          ? Deferred.succeed(shown, undefined).pipe(Effect.andThen(Deferred.await(resume)))
          : Effect.void,
      ),
      Effect.result,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.await(shown);
    yield* TestClock.adjust("61 seconds");
    yield* Deferred.succeed(resume, undefined);
    yield* TestClock.adjust("5 seconds");
    assert.isTrue(Result.isFailure(yield* Fiber.join(attempt)));
    assert.lengthOf(provider.polls, 0);
  }).pipe(Effect.provide(layer(provider)));
});

/**
 * A rotating issuer with the fleet's refresh policy: a used refresh token is
 * accepted again inside the grace window, a later reuse revokes the grant, and
 * the grant lapses when it goes `slidingMs` without a refresh.
 */
const rotatingIssuer = (options: { graceMs: number; slidingMs: number; lifetime: number }) => {
  const provider = makeProvider();
  const tokens = new Map<string, { usedAt?: number; successor?: Record<string, unknown> }>();
  const state = {
    now: 0,
    revoked: false,
    lastRefreshAt: 0,
    issued: 0,
    loseResponses: 0,
    failures: [] as Array<"invalid_grant" | 429 | 503 | "network">,
    refreshes: [] as string[],
  };
  const invalidGrant = () => Response.json({ error: "invalid_grant" }, { status: 400 });
  const mint = () => {
    state.issued += 1;
    tokens.set(`rt-${state.issued}`, {});
    return {
      access_token: `at-${state.issued}`,
      refresh_token: `rt-${state.issued}`,
      expires_in: options.lifetime,
      token_type: "Bearer",
    };
  };
  const fetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    if (String(input) !== "https://auth.example/token") return provider.fetch(input, init);
    const form = new URLSearchParams(String(init?.body));
    if (form.get("grant_type") === "authorization_code") {
      state.revoked = false;
      state.lastRefreshAt = state.now;
      return Response.json(mint());
    }
    const presented = form.get("refresh_token") ?? "";
    state.refreshes.push(presented);
    const failure = state.failures.shift();
    if (failure === "network") throw new TypeError("fetch failed");
    if (failure === "invalid_grant") return invalidGrant();
    if (failure !== undefined) return Response.json({ error: "unavailable" }, { status: failure });
    const token = tokens.get(presented);
    if (state.revoked || token === undefined || state.now - state.lastRefreshAt > options.slidingMs)
      return invalidGrant();
    if (token.usedAt !== undefined) {
      if (state.now - token.usedAt <= options.graceMs) return Response.json(token.successor);
      state.revoked = true;
      return invalidGrant();
    }
    token.usedAt = state.now;
    token.successor = mint();
    state.lastRefreshAt = state.now;
    if (state.loseResponses > 0) {
      state.loseResponses -= 1;
      throw new TypeError("fetch failed");
    }
    return Response.json(token.successor);
  };
  /** Moves T3's clock and the issuer's together. */
  const advance = (duration: Duration.Input) => {
    state.now += Duration.toMillis(Duration.fromInputUnsafe(duration));
    return TestClock.adjust(duration);
  };
  return { fetch, state, advance };
};

const DAY = 24 * 60 * 60 * 1_000;
const fleetIssuer = (lifetime = 3600) =>
  rotatingIssuer({ graceMs: 60_000, slidingMs: 30 * DAY, lifetime });

/**
 * Steps virtual time until `done`. One large adjust can return before the
 * renewal fiber's promise-based refresh settles, so small steps let it land.
 */
const advanceUntil = (
  issuer: ReturnType<typeof rotatingIssuer>,
  done: () => boolean,
  step: Duration.Input,
  limit: number,
) =>
  Effect.gen(function* () {
    for (let index = 0; index < limit && !done(); index += 1) yield* issuer.advance(step);
    assert.isTrue(done());
  });

/** A secret map that tells a test when T3 saved a sign-in. */
class WatchedSecrets extends Map<string, Uint8Array> {
  saves = 0;
  override set(name: string, value: Uint8Array) {
    super.set(name, value);
    this.saves += 1;
    return this;
  }
  record() {
    const [bytes] = [...this.values()];
    return JSON.parse(new TextDecoder().decode(bytes)) as {
      tokens?: { access_token: string; refresh_token?: string };
      needsAuth?: boolean;
      refreshedAt?: number;
    };
  }
}

it.effect("renews an idle sign-in daily so a 30-day sliding grant never lapses", () => {
  const issuer = fleetIssuer(7 * 24 * 3600);
  const stored = new WatchedSecrets();
  return Effect.gen(function* () {
    const remoteAuth = yield* signedIn;
    for (let day = 1; day <= 40; day += 1) {
      const saves = stored.saves;
      yield* advanceUntil(issuer, () => stored.saves > saves, "30 minutes", 100);
    }
    assert.isFalse(issuer.state.revoked);
    assert.isAtLeast(issuer.state.refreshes.length, 40);
    // Daily, not every five-minute check.
    assert.isAtMost(issuer.state.refreshes.length, 41);
    assert.deepEqual(
      issuer.state.refreshes,
      issuer.state.refreshes.map((_, index) => `rt-${index + 1}`),
    );
    assert.equal((yield* remoteAuth.status({})).linear?.status, "connected");
  }).pipe(Effect.provide(layer(issuer, undefined, stored, { renewInBackground: true })));
});

it.effect("without background renewal the same idle grant lapses", () => {
  const issuer = fleetIssuer(7 * 24 * 3600);
  return Effect.gen(function* () {
    const remoteAuth = yield* signedIn;
    const server = yield* remoteAuth.resolveServer("linear", null);
    yield* issuer.advance("31 days");
    assert.isTrue(Result.isFailure(yield* Effect.result(remoteAuth.accessToken(server))));
    assert.deepEqual(issuer.state.refreshes, ["rt-1", "rt-1"]);
    assert.equal((yield* remoteAuth.status({})).linear?.status, "needs-auth");
  }).pipe(Effect.provide(layer(issuer)));
});

it.effect("renews an access token in the background before it expires", () => {
  const issuer = fleetIssuer();
  const stored = new WatchedSecrets();
  return Effect.gen(function* () {
    yield* signedIn;
    const saves = stored.saves;
    yield* advanceUntil(issuer, () => stored.saves > saves, "1 minute", 60);
    assert.deepEqual(issuer.state.refreshes, ["rt-1"]);
    const record = stored.record();
    assert.equal(record.tokens?.access_token, "at-2");
    assert.isBelow(record.refreshedAt ?? Infinity, 3_600_000);
  }).pipe(Effect.provide(layer(issuer, undefined, stored, { renewInBackground: true })));
});

it.effect("retries a refresh whose response was lost inside the issuer's grace window", () => {
  const issuer = fleetIssuer();
  return Effect.gen(function* () {
    const remoteAuth = yield* signedIn;
    const server = yield* remoteAuth.resolveServer("linear", null);
    yield* issuer.advance("2 hours");
    issuer.state.loseResponses = 1;
    assert.equal((yield* remoteAuth.accessToken(server)).accessToken, "at-2");
    assert.deepEqual(issuer.state.refreshes, ["rt-1", "rt-1"]);
    yield* issuer.advance("2 hours");
    assert.equal((yield* remoteAuth.accessToken(server)).accessToken, "at-3");
    assert.deepEqual(issuer.state.refreshes, ["rt-1", "rt-1", "rt-2"]);
    assert.isFalse(issuer.state.revoked);
  }).pipe(Effect.provide(layer(issuer)));
});

it.effect("marks needs-auth only when invalid_grant survives one retry", () => {
  const issuer = fleetIssuer();
  const stored = new WatchedSecrets();
  return Effect.gen(function* () {
    const remoteAuth = yield* signedIn;
    const server = yield* remoteAuth.resolveServer("linear", null);
    yield* issuer.advance("2 hours");
    issuer.state.failures = ["invalid_grant"];
    assert.equal((yield* remoteAuth.accessToken(server)).accessToken, "at-2");
    assert.deepEqual(issuer.state.refreshes, ["rt-1", "rt-1"]);

    yield* issuer.advance("2 hours");
    issuer.state.failures = ["invalid_grant", "invalid_grant"];
    const refused = yield* Effect.flip(remoteAuth.accessToken(server));
    assert.equal(refused._tag, "McpOAuthError");
    assert.deepEqual(issuer.state.refreshes, ["rt-1", "rt-1", "rt-2", "rt-2"]);
    assert.equal((yield* remoteAuth.status({})).linear?.status, "needs-auth");
    assert.isUndefined(stored.record().tokens?.refresh_token);
  }).pipe(Effect.provide(layer(issuer, undefined, stored)));
});

it.effect("keeps the sign-in through timeouts, rate limits, 5xx and network errors", () => {
  const issuer = fleetIssuer();
  const stored = new WatchedSecrets();
  return Effect.gen(function* () {
    const remoteAuth = yield* signedIn;
    const server = yield* remoteAuth.resolveServer("linear", null);
    yield* issuer.advance("2 hours");
    for (const failure of [429, 503, "network"] as const) {
      issuer.state.failures = [failure, failure];
      const unavailable = yield* Effect.flip(remoteAuth.accessToken(server));
      assert.equal(unavailable._tag, "McpTokenRefreshUnavailable");
      assert.equal((yield* remoteAuth.status({})).linear?.status, "connected");
      const record = stored.record();
      assert.equal(record.tokens?.refresh_token, "rt-1");
      assert.notEqual(record.needsAuth, true);
    }
    assert.equal((yield* remoteAuth.accessToken(server)).accessToken, "at-2");
  }).pipe(Effect.provide(layer(issuer, undefined, stored)));
});

it.effect("keeps background renewal going after a temporary failure", () => {
  const issuer = fleetIssuer();
  const stored = new WatchedSecrets();
  return Effect.gen(function* () {
    yield* signedIn;
    issuer.state.failures = [503, 503];
    yield* advanceUntil(issuer, () => issuer.state.refreshes.length === 2, "1 minute", 60);
    const failedAt = issuer.state.now;
    const saves = stored.saves;
    yield* advanceUntil(issuer, () => stored.saves > saves, "1 minute", 60);
    // The record survives the failure and a later check renews it.
    assert.isAbove(issuer.state.now, failedAt);
    assert.deepEqual(issuer.state.refreshes, ["rt-1", "rt-1", "rt-1"]);
    assert.equal(stored.record().tokens?.access_token, "at-2");
  }).pipe(Effect.provide(layer(issuer, undefined, stored, { renewInBackground: true })));
});

it.effect("renews a short-lived token at most every half hour while idle", () => {
  const issuer = fleetIssuer(600);
  const stored = new WatchedSecrets();
  return Effect.gen(function* () {
    yield* signedIn;
    for (let minute = 0; minute < 180; minute += 1) yield* issuer.advance("1 minute");
    assert.isAtLeast(issuer.state.refreshes.length, 4);
    assert.isAtMost(issuer.state.refreshes.length, 6);
    assert.isFalse(issuer.state.revoked);
  }).pipe(Effect.provide(layer(issuer, undefined, stored, { renewInBackground: true })));
});

it.effect("an interrupted retry pause leaves the stored sign-in unchanged", () => {
  const issuer = fleetIssuer();
  const stored = new WatchedSecrets();
  return Effect.gen(function* () {
    const remoteAuth = yield* signedIn;
    const server = yield* remoteAuth.resolveServer("linear", null);
    yield* issuer.advance("2 hours");
    const before = stored.record();
    issuer.state.failures = [503];
    const request = yield* remoteAuth
      .accessToken(server)
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* advanceUntil(issuer, () => issuer.state.refreshes.length === 1, "1 millis", 1000);
    yield* Fiber.interrupt(request);
    assert.deepEqual(stored.record(), before);
    assert.equal((yield* remoteAuth.accessToken(server)).accessToken, "at-2");
  }).pipe(Effect.provide(layer(issuer, undefined, stored, { refreshRetryDelay: "10 seconds" })));
});
