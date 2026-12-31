// oxlint-disable effecttsgo/node-builtin-import -- Secret names derive from a synchronous digest.
import * as NodeCrypto from "node:crypto";

import {
  McpOAuthError,
  type McpHttpTransport,
  type McpOAuthServerInput,
  type McpOAuthSignInEvent,
  type McpOAuthSignInInput,
  type McpOAuthStatus,
  type McpOAuthStatusInput,
  type McpOAuthStatusResult,
  type ThreadToolOverrides,
} from "@t3tools/contracts/agentTools";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import { type ServerSettings } from "@t3tools/contracts/settings";
import { applyThreadToolOverrides } from "@t3tools/shared/agentTools";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  auth,
  discoverOAuthServerInfo,
  discoverAuthorizationServerMetadata,
  refreshAuthorization,
  selectResourceURL,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import {
  AccessDeniedError,
  InvalidClientError,
  InvalidGrantError,
  UnauthorizedClientError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { isGitHubHostedMcp, startGitHubDeviceSignIn } from "./githubMcpDeviceAuth.ts";

/** Where providers send the browser back after sign-in, on whatever origin the client used. */
export const MCP_OAUTH_CALLBACK_PATH = "/oauth/mcp-client/callback";

/** An http server from settings that signs in with OAuth. */
export interface McpOAuthServer {
  readonly name: string;
  readonly transport: McpHttpTransport & { readonly auth: NonNullable<McpHttpTransport["auth"]> };
}

export class McpTokenRefreshUnavailable extends Schema.TaggedError<McpTokenRefreshUnavailable>()(
  "McpTokenRefreshUnavailable",
  { server: Schema.String, detail: Schema.String },
) {}

export interface McpOAuthCredential {
  readonly accessToken: string;
  /** Stable across rotation, replaced by new consent. Older stored grants have no identifier. */
  readonly grantId: string | null;
  /** The client this grant was issued to. */
  readonly clientId: string | null;
}

export interface McpRemoteAuthShape {
  readonly status: (
    input: McpOAuthStatusInput,
  ) => Effect.Effect<McpOAuthStatusResult, McpOAuthError>;
  /** Streams the authorize URL, then `connected` once the browser comes back. */
  readonly signIn: (
    input: McpOAuthSignInInput,
  ) => Stream.Stream<McpOAuthSignInEvent, McpOAuthError>;
  readonly signOut: (input: McpOAuthServerInput) => Effect.Effect<void, McpOAuthError>;
  /** Finishes a sign-in from the callback's query; returns the server name for the page. */
  readonly complete: (query: URLSearchParams) => Effect.Effect<string, McpOAuthError>;
  /** Recheck access on every proxy request, including requests from an older session. */
  readonly resolveServer: (
    name: string,
    projectId: ProjectId | null,
    overrides?: ThreadToolOverrides,
  ) => Effect.Effect<McpOAuthServer, McpOAuthError>;
  /** A current access token, refreshed first when it is about to expire. */
  readonly accessToken: (
    server: McpOAuthServer,
  ) => Effect.Effect<McpOAuthCredential, McpOAuthError | McpTokenRefreshUnavailable>;
  /** After a 401, reuse a newer token if another request already renewed the rejected one. */
  readonly refresh: (
    server: McpOAuthServer,
    rejected?: McpOAuthCredential,
  ) => Effect.Effect<McpOAuthCredential, McpOAuthError | McpTokenRefreshUnavailable>;
}

export class McpRemoteAuth extends Context.Service<McpRemoteAuth, McpRemoteAuthShape>()(
  "t3/mcp/McpRemoteAuth",
) {}

/** One server's sign-in as kept in the secret store. */
interface StoredSignIn {
  readonly server: string;
  readonly url: string;
  tokens?: OAuthTokens;
  expiresAt?: number;
  needsAuth?: boolean;
  /** When the issuer last handed out tokens; sliding grants are renewed from it. */
  refreshedAt?: number;
  /** The redirect URL the tokens were issued for; refresh must present the same client. */
  redirectUrl?: string;
  /** The client used for this grant, including when settings change during replacement consent. */
  grantClientId?: string;
  grantId?: string;
  /** Registered clients by redirect URL, since each origin registers its own. */
  clients: Record<string, OAuthClientInformationMixed>;
  discovery?: OAuthDiscoveryState;
  /** Requested client and scopes at consent, independent of issuer defaults and token rotation. */
  grantConfig?: string;
  /** Older versions only recorded the configuration for device grants. */
  deviceGrant?: string;
}

interface PendingSignIn {
  readonly projectId: ProjectId | null;
  readonly record: StoredSignIn;
  readonly server: McpOAuthServer;
  readonly redirectUrl: string;
  readonly codeVerifier: string;
  readonly done: Deferred.Deferred<void, McpOAuthError>;
}

const SIGN_IN_TIMEOUT = Duration.minutes(10);
/** Refresh this long before the stated expiry so a token never dies mid-request. */
const EXPIRY_MARGIN_MS = 60_000;
const REFRESH_TIMEOUT_MS = 30_000;
/**
 * Issuers accept a rotated refresh token again for about a minute, so one
 * retry recovers a refresh whose response was lost after the issuer rotated.
 */
const REFRESH_RETRY_DELAY = Duration.seconds(3);
/** Background renewal: how often to look, and how close to expiry a token gets renewed. */
const RENEWAL_INTERVAL_MS = 5 * 60_000;
const RENEWAL_JITTER_MS = 60_000;
const RENEWAL_LEAD_MS = 15 * 60_000;
/** Short-lived tokens are renewed for expiry at most this often while idle. */
const RENEWAL_MIN_GAP_MS = 30 * 60_000;
/** Sliding grants (30 days at most issuers) never lapse when every grant is used daily. */
const RENEWAL_MAX_AGE_MS = 24 * 60 * 60_000;
const RENEWAL_BACKOFF_BASE_MS = 10 * 60_000;
const RENEWAL_BACKOFF_MAX_MS = 60 * 60_000;

const secretName = (server: McpOAuthServer) =>
  `mcp-oauth-${NodeCrypto.createHash("sha256")
    .update(`${server.name}\n${server.transport.url}`)
    .digest("hex")
    .slice(0, 32)}`;

const normalizedScopes = (scopes: readonly string[]) => [...new Set(scopes)].sort();

const grantConfigFor = (server: McpOAuthServer) =>
  JSON.stringify([server.transport.auth.clientId, normalizedScopes(server.transport.auth.scopes)]);

const tokenIsFresh = (record: StoredSignIn, now: number) => {
  const lifetime = record.tokens?.expires_in;
  // Reserve at most a tenth of short-lived tokens for requests already in flight.
  const margin =
    lifetime === undefined ? EXPIRY_MARGIN_MS : Math.min(EXPIRY_MARGIN_MS, (lifetime * 1_000) / 10);
  return record.expiresAt === undefined || record.expiresAt - margin > now;
};

function setTokens(record: StoredSignIn, tokens: OAuthTokens, redirectUrl: string, now: number) {
  record.tokens = tokens;
  record.redirectUrl = redirectUrl;
  record.needsAuth = false;
  record.refreshedAt = now;
  if (tokens.expires_in === undefined) delete record.expiresAt;
  else record.expiresAt = now + tokens.expires_in * 1_000;
}

function grantClient(
  record: StoredSignIn,
  server: McpOAuthServer,
): OAuthClientInformationMixed | undefined {
  const registered =
    record.redirectUrl === undefined ? undefined : record.clients[record.redirectUrl];
  if (record.grantClientId !== undefined) {
    return registered?.client_id === record.grantClientId
      ? registered
      : { client_id: record.grantClientId };
  }
  // Older records used the configured client in preference to a cached registration.
  return server.transport.auth.clientId === undefined
    ? registered
    : { client_id: server.transport.auth.clientId };
}

function matchesConsent(server: McpOAuthServer, record: StoredSignIn): boolean {
  const bound = record.grantConfig ?? record.deviceGrant;
  if (bound !== undefined) return bound === grantConfigFor(server);

  // Legacy browser grants did not retain the requested scopes. Do not assume
  // that a scoped grant can serve a different client or a narrower request.
  const { clientId, scopes } = server.transport.auth;
  const registered =
    record.redirectUrl === undefined ? undefined : record.clients[record.redirectUrl];
  const client = clientId ?? registered?.client_id;
  if (record.grantClientId !== undefined && client !== record.grantClientId) return false;
  return (
    scopes.length === 0 &&
    !(registered && "scope" in registered && registered.scope) &&
    !record.tokens?.scope
  );
}

// Older builds marked temporary issuer failures as needs-auth. Settings and
// tool calls can still use that grant if T3 has everything needed to renew it.
const needsSignIn = (server: McpOAuthServer, record: StoredSignIn) =>
  !matchesConsent(server, record) ||
  (record.needsAuth === true &&
    (!record.tokens?.refresh_token || !record.redirectUrl || !grantClient(record, server)));

/** Records without `refreshedAt` predate background renewal and are renewed once at startup. */
const renewalDue = (record: StoredSignIn, now: number) => {
  if (!record.tokens?.refresh_token) return false;
  if (record.refreshedAt === undefined || now - record.refreshedAt >= RENEWAL_MAX_AGE_MS)
    return true;
  return (
    record.expiresAt !== undefined &&
    record.expiresAt - now <= RENEWAL_LEAD_MS &&
    now - record.refreshedAt >= RENEWAL_MIN_GAP_MS
  );
};

const isOAuthServer = (
  name: string,
  transport: McpHttpTransport | { readonly type: "stdio" },
): McpOAuthServer | undefined =>
  transport.type === "http" && transport.auth !== undefined
    ? { name, transport: { ...transport, auth: transport.auth } }
    : undefined;

/** OAuth servers some Tools entry still points at, keyed by their stored sign-in. */
const referencedServers = (settings: ServerSettings) => {
  const servers = new Map<string, McpOAuthServer>();
  const projectIds = [null, ...(Object.keys(settings.projectSettingsOverrides) as ProjectId[])];
  for (const projectId of projectIds) {
    const { mcpServers } = resolveProjectSettings(settings, projectId).settings;
    for (const [name, config] of Object.entries(mcpServers)) {
      const server = isOAuthServer(name, config.transport);
      if (server !== undefined) servers.set(secretName(server), server);
    }
  }
  return servers;
};

const describe = (cause: unknown): string =>
  cause instanceof Error && cause.message.length > 0 ? cause.message : String(cause);

export interface McpRemoteAuthOptions {
  /** Replaces global fetch for discovery, registration and token requests. */
  readonly fetch?: FetchLike;
  /** Renew stored sign-ins on a timer while T3 runs. Defaults to true. */
  readonly renewInBackground?: boolean;
  readonly refreshRetryDelay?: Duration.Input;
}

export const make = Effect.fn("McpRemoteAuth.make")(function* (options: McpRemoteAuthOptions = {}) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const settingsService = yield* ServerSettingsService;
  const pending = new Map<string, PendingSignIn>();
  const grantLocks = yield* KeyedLock.make<string>();
  const deviceAttempts = new Map<string, Deferred.Deferred<never, McpOAuthError>>();
  const fetchFn = options.fetch;
  const refreshRetryDelay = options.refreshRetryDelay ?? REFRESH_RETRY_DELAY;

  const fail = (server: string, detail: string) => new McpOAuthError({ server, detail });

  const load = (server: McpOAuthServer) =>
    secrets.get(secretName(server)).pipe(
      Effect.map(
        Option.match({
          onNone: (): StoredSignIn => ({
            server: server.name,
            url: server.transport.url,
            clients: {},
          }),
          onSome: (bytes) => JSON.parse(new TextDecoder().decode(bytes)) as StoredSignIn,
        }),
      ),
      Effect.mapError(() => fail(server.name, "Could not read the stored sign-in.")),
    );

  const save = (server: McpOAuthServer, record: StoredSignIn) =>
    secrets
      .set(secretName(server), new TextEncoder().encode(JSON.stringify(record)))
      .pipe(Effect.mapError(() => fail(server.name, "Could not store the sign-in.")));

  /**
   * The SDK drives discovery, registration, PKCE, exchange and refresh through
   * this provider. It mutates `record` in memory; callers persist it after.
   */
  const makeProvider = (
    server: McpOAuthServer,
    record: StoredSignIn,
    redirectUrl: string,
    now: number,
    hooks: {
      readonly state?: string;
      readonly codeVerifier?: string;
      readonly onAuthorize?: (url: URL, codeVerifier: string) => void;
    },
  ): OAuthClientProvider => {
    let verifier = hooks.codeVerifier ?? "";
    const { scopes, clientId } = server.transport.auth;
    return {
      get redirectUrl() {
        return redirectUrl;
      },
      get clientMetadata() {
        return {
          client_name: "T3 Code",
          redirect_uris: [redirectUrl],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          ...(scopes.length > 0 ? { scope: scopes.join(" ") } : {}),
        };
      },
      ...(hooks.state === undefined ? {} : { state: () => hooks.state as string }),
      clientInformation: () =>
        clientId === undefined ? record.clients[redirectUrl] : { client_id: clientId },
      saveClientInformation: (information) => {
        record.clients[redirectUrl] = {
          ...(scopes.length > 0 ? { scope: scopes.join(" ") } : {}),
          ...information,
        };
      },
      tokens: () => record.tokens,
      saveTokens: (tokens) => setTokens(record, tokens, redirectUrl, now),
      redirectToAuthorization: (url) => {
        hooks.onAuthorize?.(url, verifier);
      },
      saveCodeVerifier: (codeVerifier) => {
        verifier = codeVerifier;
      },
      codeVerifier: () => verifier,
      discoveryState: () => record.discovery,
      saveDiscoveryState: (state) => {
        record.discovery = state;
      },
      invalidateCredentials: (scope) => {
        if (scope === "all" || scope === "tokens") delete record.tokens;
        if (scope === "all" || scope === "client") delete record.clients[redirectUrl];
        if (scope === "all" || scope === "discovery") delete record.discovery;
      },
    };
  };

  const runAuth = (
    server: McpOAuthServer,
    provider: OAuthClientProvider,
    authorizationCode?: string,
  ) =>
    Effect.tryPromise({
      try: (signal) =>
        auth(provider, {
          serverUrl: server.transport.url,
          ...(authorizationCode === undefined ? {} : { authorizationCode }),
          ...(server.transport.auth.scopes.length > 0
            ? { scope: server.transport.auth.scopes.join(" ") }
            : {}),
          fetchFn: (url, init) =>
            (fetchFn ?? fetch)(url, {
              ...init,
              signal: AbortSignal.any([
                signal,
                AbortSignal.timeout(15_000),
                ...(init?.signal ? [init.signal] : []),
              ]),
            }),
        }),
      catch: (cause) => fail(server.name, `Sign-in with ${server.name} failed: ${describe(cause)}`),
    });

  const effectiveServers = (projectId: ProjectId | null, overrides?: ThreadToolOverrides) =>
    settingsService.getSettings.pipe(
      Effect.map(
        (settings) =>
          applyThreadToolOverrides(resolveProjectSettings(settings, projectId).settings, overrides)
            .mcpServers,
      ),
      Effect.mapError(() => fail("", "Could not read settings.")),
    );

  const findServer = (
    name: string,
    projectId: ProjectId | null,
    requireEnabled: boolean,
    overrides?: ThreadToolOverrides,
  ) =>
    effectiveServers(projectId, overrides).pipe(
      Effect.flatMap((servers) => {
        const config = servers[name];
        const server =
          config === undefined || (requireEnabled && !config.enabled)
            ? undefined
            : isOAuthServer(name, config.transport);
        return server === undefined
          ? Effect.fail(fail(name, `${name} is not an enabled server that signs in with OAuth.`))
          : Effect.succeed(server);
      }),
    );

  const statusOf = (server: McpOAuthServer, record: StoredSignIn): McpOAuthStatus => {
    if (record.tokens === undefined) return { status: "signed-out" };
    if (needsSignIn(server, record)) return { status: "needs-auth" };
    return record.expiresAt === undefined
      ? { status: "connected" }
      : { status: "connected", expiresAt: record.expiresAt };
  };

  const status: McpRemoteAuthShape["status"] = Effect.fn("McpRemoteAuth.status")(function* (input) {
    const servers = yield* effectiveServers(input.projectId ?? null);
    const result: Record<string, McpOAuthStatus> = {};
    for (const [name, config] of Object.entries(servers)) {
      const server = isOAuthServer(name, config.transport);
      if (server !== undefined) result[name] = statusOf(server, yield* load(server));
    }
    return result;
  });

  const redirectUrlFor = (server: string, origin: string) =>
    Effect.try({
      try: () => {
        const url = new URL(origin);
        if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(origin);
        return new URL(MCP_OAUTH_CALLBACK_PATH, url.origin).href;
      },
      catch: () => fail(server, `${origin} is not an http or https origin.`),
    });

  const signInWithDevice = Effect.fn("McpRemoteAuth.signInWithDevice")(function* (
    server: McpOAuthServer,
    projectId: ProjectId | null,
    redirectUrl: string,
  ) {
    const key = secretName(server);
    const cancelled = yield* Deferred.make<never, McpOAuthError>();
    yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const previous = deviceAttempts.get(key);
        deviceAttempts.set(key, cancelled);
        if (previous)
          yield* Deferred.fail(previous, fail(server.name, "A newer sign-in replaced this one."));
      }),
      () =>
        Effect.sync(() => {
          if (deviceAttempts.get(key) === cancelled) deviceAttempts.delete(key);
        }),
    );
    const stopped = Deferred.await(cancelled);
    const challenge = yield* Effect.raceFirst(startGitHubDeviceSignIn(server, fetchFn), stopped);
    const connected = Effect.gen(function* () {
      const tokens = yield* Effect.raceFirst(challenge.poll, stopped);
      yield* grantLocks.withLock(
        key,
        Effect.gen(function* () {
          const current = yield* findServer(server.name, projectId, false);
          if (
            deviceAttempts.get(key) !== cancelled ||
            secretName(current) !== key ||
            grantConfigFor(current) !== grantConfigFor(server)
          ) {
            return yield* fail(server.name, "This sign-in is no longer active.");
          }
          const record = yield* load(server);
          record.discovery = challenge.discovery;
          record.grantConfig = grantConfigFor(server);
          record.grantId = NodeCrypto.randomUUID();
          if (server.transport.auth.clientId !== undefined)
            record.grantClientId = server.transport.auth.clientId;
          setTokens(record, tokens, redirectUrl, yield* Clock.currentTimeMillis);
          yield* save(server, record);
        }),
      );
      return { type: "connected" } as const;
    });
    return Stream.make(challenge.prompt).pipe(Stream.concat(Stream.fromEffect(connected)));
  });

  const prepareBrowserSignIn = Effect.fn("McpRemoteAuth.prepareBrowserSignIn")(function* (
    server: McpOAuthServer,
    projectId: ProjectId | null,
    redirectUrl: string,
  ) {
    const state = NodeCrypto.randomBytes(24).toString("base64url");
    const done = yield* Deferred.make<void, McpOAuthError>();
    const entry = yield* Effect.acquireRelease(
      grantLocks.withLock(
        secretName(server),
        load(server).pipe(
          Effect.map((record) => {
            const entry = { server, projectId, record, redirectUrl, codeVerifier: "", done };
            pending.set(state, entry);
            return entry;
          }),
        ),
      ),
      () => Effect.sync(() => pending.delete(state)),
    );
    const { record } = entry;
    let authorizeUrl: URL | undefined;
    const provider = makeProvider(server, record, redirectUrl, yield* Clock.currentTimeMillis, {
      state,
      onAuthorize: (url, verifier) => {
        authorizeUrl = url;
        entry.codeVerifier = verifier;
      },
    });
    // Keep the active grant and its registered client usable until the callback succeeds.
    delete record.tokens;
    const registered = record.clients[redirectUrl];
    const scope = registered && "scope" in registered ? registered.scope : undefined;
    const registeredScopes = normalizedScopes(scope?.split(/\s+/u).filter(Boolean) ?? []);
    const requestedScopes = normalizedScopes(server.transport.auth.scopes);
    if (registeredScopes.join(" ") !== requestedScopes.join(" ")) {
      delete record.clients[redirectUrl];
    }
    yield* Effect.raceFirst(runAuth(server, provider), Deferred.await(done));
    if (authorizeUrl === undefined) {
      return yield* fail(server.name, `${server.name} did not return a sign-in page.`);
    }
    const connected = Deferred.await(done).pipe(
      Effect.timeoutOrElse({
        duration: SIGN_IN_TIMEOUT,
        orElse: () => Effect.fail(fail(server.name, "The sign-in timed out.")),
      }),
      Effect.as<McpOAuthSignInEvent>({ type: "connected" }),
    );
    const authorize: McpOAuthSignInEvent = {
      type: "authorize",
      authorizationUrl: authorizeUrl.href,
    };
    return Stream.make(authorize).pipe(Stream.concat(Stream.fromEffect(connected)));
  });

  const signIn: McpRemoteAuthShape["signIn"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const projectId = input.projectId ?? null;
        const server = yield* findServer(input.server, projectId, false);
        const redirectUrl = yield* redirectUrlFor(server.name, input.callbackOrigin);
        if (isGitHubHostedMcp(server.transport.url))
          return yield* signInWithDevice(server, projectId, redirectUrl);
        return yield* prepareBrowserSignIn(server, projectId, redirectUrl);
      }),
    );

  const complete: McpRemoteAuthShape["complete"] = Effect.fn("McpRemoteAuth.complete")(
    function* (query) {
      const state = query.get("state") ?? "";
      const entry = pending.get(state);
      if (entry === undefined) {
        return yield* fail("", "This sign-in link is no longer active. Start the sign-in again.");
      }
      const { server } = entry;
      const error = query.get("error");
      const code = query.get("code");
      const outcome = yield* Effect.gen(function* () {
        if (!pending.delete(state))
          return yield* fail(server.name, "This sign-in is no longer active.");
        if (error !== null) {
          return yield* fail(
            server.name,
            `${server.name} declined the sign-in: ${query.get("error_description") ?? error}`,
          );
        }
        if (code === null) return yield* fail(server.name, "The sign-in returned no code.");
        const { record } = entry;
        // RFC 9207: a returned `iss` must be the issuer we started with, and a
        // server that promises one must send it, so a mix-up attack can't swap
        // in a code from another authorization server.
        const metadata = record.discovery?.authorizationServerMetadata;
        const iss = query.get("iss");
        const issRequired =
          metadata !== undefined &&
          "authorization_response_iss_parameter_supported" in metadata &&
          metadata.authorization_response_iss_parameter_supported === true;
        if (iss === null ? issRequired : iss !== metadata?.issuer) {
          return yield* fail(server.name, "The sign-in came back from an unexpected issuer.");
        }
        const check = Effect.gen(function* () {
          const current = yield* findServer(server.name, entry.projectId, false);
          if (
            secretName(current) !== secretName(server) ||
            grantConfigFor(current) !== grantConfigFor(server)
          )
            return yield* fail(server.name, "This sign-in is no longer active.");
        });
        yield* check;
        const provider = makeProvider(
          server,
          record,
          entry.redirectUrl,
          yield* Clock.currentTimeMillis,
          { codeVerifier: entry.codeVerifier },
        );
        yield* runAuth(server, provider, code);
        yield* check;
        record.grantConfig = grantConfigFor(server);
        record.grantId = NodeCrypto.randomUUID();
        const current = yield* load(server);
        const registered = record.clients[entry.redirectUrl];
        const clientId = server.transport.auth.clientId ?? registered?.client_id;
        if (clientId !== undefined) record.grantClientId = clientId;
        record.clients = { ...current.clients };
        if (registered !== undefined) record.clients[entry.redirectUrl] = registered;
        yield* save(server, record);
      }).pipe((effect) => grantLocks.withLock(secretName(server), effect), Effect.exit);
      yield* Deferred.done(entry.done, outcome);
      return yield* outcome.pipe(Effect.as(server.name));
    },
  );

  type RefreshFailure = "client" | "grant" | "temporary";

  /** One refresh request. It never starts a new grant, unlike interactive SDK auth. */
  const requestRefresh = (
    server: McpOAuthServer,
    record: StoredSignIn,
    provider: OAuthClientProvider,
    clientInformation: OAuthClientInformationMixed,
    refreshToken: string,
  ) =>
    Effect.tryPromise({
      try: async () => {
        const signal = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
        const fetchRefresh: FetchLike = async (url, init) => {
          const response = await (fetchFn ?? fetch)(url, { ...init, signal });
          if (response.status === 429 || response.status >= 500) {
            await response.body?.cancel();
            throw new Error("The OAuth issuer is temporarily unavailable.");
          }
          return response;
        };
        const discovery =
          record.discovery ??
          (await discoverOAuthServerInfo(server.transport.url, { fetchFn: fetchRefresh }));
        const metadata =
          discovery.authorizationServerMetadata ??
          (await discoverAuthorizationServerMetadata(discovery.authorizationServerUrl, {
            fetchFn: fetchRefresh,
          }));
        const resource = await selectResourceURL(
          server.transport.url,
          provider,
          discovery.resourceMetadata,
        );
        const tokens = await refreshAuthorization(discovery.authorizationServerUrl, {
          ...(metadata === undefined ? {} : { metadata }),
          clientInformation,
          refreshToken,
          ...(resource === undefined ? {} : { resource }),
          fetchFn: fetchRefresh,
        });
        return {
          tokens,
          discovery:
            metadata === undefined
              ? discovery
              : { ...discovery, authorizationServerMetadata: metadata },
        };
      },
      catch: (cause): RefreshFailure => {
        if (cause instanceof InvalidClientError || cause instanceof UnauthorizedClientError)
          return "client";
        if (cause instanceof InvalidGrantError || cause instanceof AccessDeniedError)
          return "grant";
        // Timeouts, network errors, 429, 5xx and malformed replies.
        return "temporary";
      },
    }).pipe(Effect.result);

  const renew = (
    server: McpOAuthServer,
    observed: McpOAuthCredential | undefined,
    reason: "expiry" | "rejection" | "renewal",
  ) =>
    grantLocks.withLock(
      secretName(server),
      // Each request and the save after it are atomic; the pause between attempts
      // is not, so shutdown never waits on it. Interrupted there, nothing changed.
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const record = yield* load(server);
          if (record.tokens === undefined || record.redirectUrl === undefined) {
            return yield* fail(server.name, `Sign in to ${server.name} in Settings → Tools.`);
          }
          if (needsSignIn(server, record)) {
            return yield* fail(server.name, `${server.name} needs you to sign in again.`);
          }
          const grantId = record.grantId ?? null;
          if (observed !== undefined && observed.grantId !== grantId) {
            return yield* new McpTokenRefreshUnavailable({
              server: server.name,
              detail: `The sign-in for ${server.name} changed. Start the request again.`,
            });
          }
          const now = yield* Clock.currentTimeMillis;
          const clientId = grantClient(record, server)?.client_id ?? null;
          const current = { accessToken: record.tokens.access_token, grantId, clientId };
          if (reason === "renewal") {
            // Another request may have renewed it while this one waited for the lock.
            if (!record.needsAuth && !renewalDue(record, now)) return current;
          } else if (
            !record.needsAuth &&
            tokenIsFresh(record, now) &&
            (reason === "expiry" ||
              (observed !== undefined && observed.accessToken !== record.tokens.access_token))
          ) {
            return current;
          }
          const refreshToken = record.tokens.refresh_token;
          if (!refreshToken) {
            yield* save(server, { ...record, needsAuth: true });
            return yield* fail(server.name, `${server.name} needs you to sign in again.`);
          }
          const redirectUrl = record.redirectUrl;
          const provider = makeProvider(server, record, redirectUrl, now, {});
          const clientInformation = grantClient(record, server);
          if (!clientInformation) {
            yield* save(server, { ...record, needsAuth: true });
            return yield* fail(server.name, `${server.name} needs you to sign in again.`);
          }
          const attempt = requestRefresh(server, record, provider, clientInformation, refreshToken);
          let result = yield* attempt;
          // A lost response (the issuer rotated, the reply never came) and a reuse
          // rejection inside the issuer's grace window both clear on one retry with
          // the same token. Only a refusal that survives it ends the grant.
          if (Result.isFailure(result) && result.failure !== "client") {
            yield* restore(Effect.sleep(refreshRetryDelay));
            result = yield* attempt;
          }
          if (Result.isFailure(result)) {
            if (result.failure !== "temporary") {
              delete record.tokens.refresh_token;
              if (result.failure === "client") delete record.clients[redirectUrl];
              record.needsAuth = true;
              yield* save(server, record);
              return yield* fail(server.name, `${server.name} needs you to sign in again.`);
            }
            return yield* new McpTokenRefreshUnavailable({
              server: server.name,
              detail: `Could not refresh ${server.name}. Try the request again.`,
            });
          }
          record.discovery = result.success.discovery;
          setTokens(record, result.success.tokens, redirectUrl, yield* Clock.currentTimeMillis);
          yield* save(server, record);
          return { accessToken: result.success.tokens.access_token, grantId, clientId };
        }),
      ),
    );

  const accessToken: McpRemoteAuthShape["accessToken"] = Effect.fn("McpRemoteAuth.accessToken")(
    function* (server) {
      const record = yield* load(server);
      const token = record.tokens?.access_token;
      if (token === undefined) {
        return yield* fail(server.name, `Sign in to ${server.name} in Settings → Tools.`);
      }
      if (needsSignIn(server, record)) {
        return yield* fail(server.name, `${server.name} needs you to sign in again.`);
      }
      const now = yield* Clock.currentTimeMillis;
      const credential = {
        accessToken: token,
        grantId: record.grantId ?? null,
        clientId: grantClient(record, server)?.client_id ?? null,
      };
      if (!record.needsAuth && tokenIsFresh(record, now)) return credential;
      return yield* renew(server, credential, "expiry");
    },
  );

  /** Revokes the grant where the provider supports it, then deletes the stored sign-in. */
  const forget = Effect.fn("McpRemoteAuth.forget")(
    function* (server: McpOAuthServer) {
      const attempt = deviceAttempts.get(secretName(server));
      if (attempt) {
        deviceAttempts.delete(secretName(server));
        yield* Deferred.fail(attempt, fail(server.name, "The sign-in was cancelled."));
      }
      const key = secretName(server);
      for (const [state, entry] of pending) {
        if (secretName(entry.server) !== key) continue;
        pending.delete(state);
        yield* Deferred.fail(entry.done, fail(server.name, "The sign-in was cancelled."));
      }
      const record = yield* load(server);
      // RFC 8414 lists the revocation endpoint; the SDK's metadata type omits it.
      const metadata = record.discovery?.authorizationServerMetadata;
      const revocation =
        metadata !== undefined && "revocation_endpoint" in metadata
          ? metadata.revocation_endpoint
          : undefined;
      const endpoint = typeof revocation === "string" ? revocation : undefined;
      const client = grantClient(record, server);
      const token = record.tokens?.refresh_token ?? record.tokens?.access_token;
      if (endpoint !== undefined && token !== undefined && client !== undefined) {
        // Best effort (RFC 7009): the local tokens go either way.
        yield* Effect.tryPromise({
          try: () =>
            (fetchFn ?? fetch)(endpoint, {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({ token, client_id: client.client_id }).toString(),
            }),
          catch: () => fail(server.name, "Token revocation request failed."),
        }).pipe(Effect.ignore);
      }
      yield* secrets
        .remove(secretName(server))
        .pipe(Effect.mapError(() => fail(server.name, "Could not remove the stored sign-in.")));
    },
    (effect, server) => grantLocks.withLock(secretName(server), effect),
  );

  const signOut: McpRemoteAuthShape["signOut"] = Effect.fn("McpRemoteAuth.signOut")(
    function* (input) {
      yield* forget(yield* findServer(input.server, input.projectId ?? null, false));
    },
  );

  // A sign-in belongs to a server name and URL. Once no Tools entry (environment,
  // project override or plugin) points at that pair, the grant goes with it.
  const changes = yield* settingsService.subscribeChanges;
  let lastReferenced = referencedServers(yield* settingsService.getSettings.pipe(Effect.orDie));
  yield* Effect.forkScoped(
    Stream.runForEach(changes, (settings) => {
      const previous = lastReferenced;
      lastReferenced = referencedServers(settings);
      const removed = [...previous].filter(([key]) => !lastReferenced.has(key));
      return Effect.forEach(removed, ([, server]) => forget(server).pipe(Effect.ignore), {
        discard: true,
      });
    }),
  );

  // An idle T3 still renews every grant, so issuer grant limits never lapse
  // while it runs. Failures back off per server; temporary ones never end a grant.
  const backoff = new Map<string, { failures: number; notBefore: number }>();
  const renewOne = Effect.fn("McpRemoteAuth.renewOne")(function* (
    key: string,
    server: McpOAuthServer,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if ((backoff.get(key)?.notBefore ?? 0) > now) return;
    const record = yield* load(server);
    if (record.tokens === undefined || needsSignIn(server, record)) return;
    if (!record.needsAuth && !renewalDue(record, now)) return;
    const outcome = yield* Effect.exit(renew(server, undefined, "renewal"));
    if (outcome._tag === "Success") {
      backoff.delete(key);
      return;
    }
    const failures = (backoff.get(key)?.failures ?? 0) + 1;
    const ceiling = Math.min(RENEWAL_BACKOFF_BASE_MS * 2 ** (failures - 1), RENEWAL_BACKOFF_MAX_MS);
    const delay = ceiling / 2 + (yield* Random.nextBetween(0, ceiling / 2));
    backoff.set(key, { failures, notBefore: (yield* Clock.currentTimeMillis) + delay });
    yield* Effect.logWarning(`Could not renew the ${server.name} sign-in; retrying later.`);
  });
  const renewAll = Effect.gen(function* () {
    for (const [key, server] of lastReferenced) {
      // A corrupt record must not end renewal for the others. Not logged: a
      // JSON parse error quotes the stored record.
      yield* renewOne(key, server).pipe(Effect.ignoreCause);
    }
  });
  if (options.renewInBackground !== false) {
    const pause = (baseMs: number) =>
      Random.nextBetween(0, RENEWAL_JITTER_MS).pipe(
        Effect.flatMap((jitter) => Effect.sleep(Duration.millis(baseMs + jitter))),
      );
    yield* Effect.forkScoped(
      pause(0).pipe(
        Effect.andThen(renewAll.pipe(Effect.andThen(pause(RENEWAL_INTERVAL_MS)), Effect.forever)),
      ),
    );
  }

  return McpRemoteAuth.of({
    status,
    signIn,
    signOut,
    complete,
    resolveServer: Effect.fn("McpRemoteAuth.resolveServer")((name, projectId, overrides) =>
      findServer(name, projectId, true, overrides),
    ),
    accessToken,
    refresh: Effect.fn("McpRemoteAuth.refresh")((server, rejected) =>
      renew(server, rejected, "rejection"),
    ),
  });
});

export const layer = Layer.effect(McpRemoteAuth, make());
