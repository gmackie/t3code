import { RelayPortalScheme as Scheme } from "@t3tools/contracts/relay";
import { and, eq, gt, lte } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import {
  relayPortalGrants as grants,
  relayPortalSignIns as attempts,
} from "../persistence/schema.ts";

// Keyed by the relay's own sign-in issuer, so a relay can't mix stages or be
// pointed at any other address. Credentials go only to these.
const stages = new Map([
  [
    "https://id.gmac.io/api/auth",
    { issuer: "https://id.gmac.io/mcp-oauth", resource: "https://mcp.gmac.io/mcp" },
  ],
  [
    "https://nathan-stg.gmac.io/api/auth",
    {
      issuer: "https://nathan-stg.gmac.io/mcp-oauth",
      resource: "https://relay-portal-stg.gmac.io/mcp",
    },
  ],
]);
export const scopes = ["portal:read", "portal:call", "portal:manage"];
const Attempt = Schema.Struct({
  clientId: Schema.NonEmptyString,
  verifier: Schema.NonEmptyString,
  scheme: Scheme,
  code: Schema.optionalKey(Schema.NonEmptyString),
});
const Grant = Schema.Struct({
  clientId: Schema.NonEmptyString,
  grantId: Schema.NonEmptyString,
  access: Schema.NonEmptyString,
  refresh: Schema.NonEmptyString,
  expiresAt: Schema.Number,
});
type Grant = typeof Grant.Type;

export class PortalGrantError extends Schema.TaggedError<PortalGrantError>()("PortalGrantError", {
  reason: Schema.Literals(["unavailable", "denied", "expired", "disconnected"]),
}) {}
const failure = (reason: PortalGrantError["reason"]) => new PortalGrantError({ reason });
const unavailable = () => failure("unavailable");
type Operation<A> = Effect.Effect<A, PortalGrantError>;

export class PortalGrant extends Context.Service<
  PortalGrant,
  {
    /** The portal this relay may use, or null when the shared sign-in is off. */
    readonly endpoint: string | null;
    readonly begin: (
      userId: string,
      scheme: typeof Scheme.Type,
    ) => Operation<{ authorizationUrl: string }>;
    readonly callback: (input: {
      state: string;
      code: string;
      iss: string;
    }) => Operation<{ receipt: string; scheme: typeof Scheme.Type }>;
    readonly finish: (userId: string, receipt: string) => Operation<void>;
    readonly status: (userId: string) => Operation<string | null>;
    readonly disconnect: (userId: string, version: string) => Operation<void>;
    readonly request: (
      userId: string,
      body: unknown,
      version: string,
    ) => Operation<{ grantId: string; data: unknown }>;
    readonly deleteAccount: (userId: string) => Operation<void>;
    readonly pruneExpired: Operation<void>;
  }
>()("t3code-relay/portal/PortalGrant") {}

const bytes = new TextEncoder();
const nonce = () => Base64Url.encode(crypto.getRandomValues(new Uint8Array(32)));
const digest = (value: string) =>
  Effect.tryPromise({
    try: async () =>
      Base64Url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.encode(value)))),
    catch: unavailable,
  });

const Tokens = Schema.Struct({
  access_token: Schema.NonEmptyString,
  refresh_token: Schema.NonEmptyString,
  token_type: Schema.Literal("Bearer"),
});
const isActive = Schema.is(
  Schema.Struct({
    active: Schema.Literal(true),
    resource: Schema.String,
    principalKind: Schema.Literal("agent"),
    sub: Schema.NonEmptyString,
    clientId: Schema.NonEmptyString,
    grantId: Schema.NonEmptyString,
    exp: Schema.Number,
    scopes: Schema.Array(Schema.String),
  }),
);
const isExpired = Schema.is(
  Schema.Struct({ error: Schema.Literals(["invalid_grant", "invalid_client"]) }),
);
const isRegistration = Schema.is(Schema.Struct({ client_id: Schema.NonEmptyString }));
const isGrantError = Schema.is(PortalGrantError);
const decodeTokens = Schema.decodeUnknownEffect(Tokens);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const make = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const stage = stages.get(config.oidcIssuer?.replace(/\/+$/u, "") ?? "");
  const supported = !!stage && !!config.oidcAudience && !!config.portalGrantKey;
  // Every request below is refused first when unsupported. Empty addresses keep it that way.
  const { issuer, resource } = stage ?? { issuer: "", resource: "" };
  // Only the pinned endpoints receive credentials. Upstream error bodies can
  // include submitted values, so never include them in relay errors or traces.
  const post = Effect.fnUntraced(function* (
    url: string,
    body: URLSearchParams | string,
    access?: string,
  ) {
    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeaders({
        ...(access ? { authorization: "Bearer " + access } : {}),
        ...(url === resource
          ? { accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" }
          : {}),
      }),
      HttpClientRequest.bodyText(
        body.toString(),
        typeof body === "string" ? "application/json" : "application/x-www-form-urlencoded",
      ),
    );
    const response = yield* client.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, {
        // Workers only supports follow and manual. Never forward credentials to a redirect.
        redirect: "manual",
        cache: "no-store",
      }),
      Effect.timeout(url === resource ? "35 seconds" : "8 seconds"),
      Effect.mapError(unavailable),
    );
    if (response.status >= 300 && response.status < 400) return yield* unavailable();
    if (url === issuer + "/revoke" && response.status === 200) return null;
    const value = yield* response.json.pipe(
      Effect.timeout("8 seconds"),
      Effect.mapError(unavailable),
    );
    if (response.status < 200 || response.status > 299) {
      if (url === issuer + "/revoke" && isExpired(value)) return null;
      if (url === issuer + "/token" && isExpired(value)) return yield* failure("expired");
      return yield* failure(
        response.status === 401 || response.status === 403 ? "denied" : "unavailable",
      );
    }
    return value;
  });

  const revoke = (clientId: string, refresh: string) =>
    post(
      issuer + "/revoke",
      new URLSearchParams({
        client_id: clientId,
        token: refresh,
        token_type_hint: "refresh_token",
      }),
    ).pipe(Effect.asVoid);

  const exchange = Effect.fnUntraced(function* (clientId: string, form: Record<string, string>) {
    const response = yield* post(
      issuer + "/token",
      new URLSearchParams({ ...form, client_id: clientId, resource }),
    );
    return yield* decodeTokens(response).pipe(Effect.mapError(unavailable));
  });

  const verify = Effect.fnUntraced(function* (
    tokens: typeof Tokens.Type,
    clientId: string,
    subject: string,
    grantId?: string,
  ) {
    // Nathan verifies the signature, issuer, resource and live grant. The relay's normal
    // Nathan sign-in and the browser granting MCP access must belong to the same person.
    const checked = yield* post(
      issuer + "/grant",
      new URLSearchParams({ resource }),
      tokens.access_token,
    );
    if (
      !isActive(checked) ||
      checked.resource !== resource ||
      checked.clientId !== clientId ||
      checked.sub !== subject ||
      (grantId !== undefined && checked.grantId !== grantId) ||
      !checked.scopes.includes("portal:read") ||
      checked.scopes.some((scope) => !scopes.includes(scope)) ||
      checked.exp * 1000 <= (yield* Clock.currentTimeMillis)
    ) {
      if (grantId !== undefined) yield* revoke(clientId, tokens.refresh_token);
      return yield* failure("denied");
    }
    return {
      clientId,
      grantId: checked.grantId,
      access: tokens.access_token,
      refresh: tokens.refresh_token,
      expiresAt: checked.exp * 1000,
    } satisfies Grant;
  });

  const db = yield* RelayDb.RelayDb;
  const transactions = yield* RelayDb.RelayTransactions;
  const redirect = config.relayIssuer + "/v1/portal/callback";
  const key = yield* Effect.cached(
    Effect.tryPromise({
      try: async () => {
        const raw = Result.getOrThrow(Hex.decode(Redacted.value(config.portalGrantKey!)));
        return crypto.subtle.importKey("raw", new Uint8Array(raw), "AES-GCM", false, [
          "encrypt",
          "decrypt",
        ]);
      },
      catch: unavailable,
    }),
  );
  const crypt = (id: string, iv: Uint8Array<ArrayBuffer>) => ({
    name: "AES-GCM",
    iv,
    additionalData: bytes.encode(encodeJson([redirect, id])),
  });
  const seal = Effect.fnUntraced(function* (id: string, value: Grant | typeof Attempt.Type) {
    const secret = yield* key;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = yield* Effect.tryPromise({
      try: () => crypto.subtle.encrypt(crypt(id, iv), secret, bytes.encode(encodeJson(value))),
      catch: unavailable,
    });
    return Base64Url.encode(new Uint8Array([...iv, ...new Uint8Array(data)]));
  });
  const open = Effect.fnUntraced(function* <A>(id: string, value: string, schema: Schema.Codec<A>) {
    const secret = yield* key;
    const json = yield* Effect.tryPromise({
      try: async () => {
        const data = Result.getOrThrow(Base64Url.decode(value));
        const plaintext = await crypto.subtle.decrypt(
          crypt(id, data.slice(0, 12)),
          secret,
          data.slice(12),
        );
        return new TextDecoder().decode(plaintext);
      },
      catch: unavailable,
    });
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(json).pipe(
      Effect.mapError(unavailable),
    );
  });

  const mapFailure = Effect.mapError((error: unknown) =>
    isGrantError(error) ? error : unavailable(),
  );
  const transaction = <A, E>(task: Effect.Effect<A, E>) =>
    transactions.withTransaction(task).pipe(mapFailure);
  const activeAccount = (userId: string) =>
    and(eq(grants.userId, userId), eq(grants.revoking, false));
  const openGrant = (row: typeof grants.$inferSelect) =>
    open(encodeJson([row.userId, row.version]), row.sealed, Grant);
  const store = Effect.fnUntraced(function* (userId: string, version: string, grant: Grant) {
    const sealed = yield* seal(encodeJson([userId, version]), grant);
    yield* db
      .insert(grants)
      .values({ userId, version, sealed })
      .onConflictDoUpdate({ target: grants.userId, set: { version, sealed, revoking: false } });
  });

  const begin = Effect.fn("relay.portal.begin")(function* (
    userId: string,
    scheme: typeof Scheme.Type,
  ) {
    if (!supported) return yield* failure("denied");
    const registration = yield* post(
      issuer + "/register",
      encodeJson({
        client_name: "T3 Code linked environments",
        redirect_uris: [redirect],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    );
    if (!isRegistration(registration)) return yield* unavailable();
    const state = nonce();
    const verifier = nonce();
    const clientId = registration.client_id;
    const pending = {
      digest: yield* digest("state:" + state),
      sealed: yield* seal(userId, { clientId, scheme, verifier }),
      expiresAtMs: (yield* Clock.currentTimeMillis) + 600_000,
    };
    yield* db
      .insert(attempts)
      .values({ userId, ...pending })
      .onConflictDoUpdate({ target: attempts.userId, set: pending });
    const url = new URL(issuer + "/authorize");
    url.search = new URLSearchParams({
      resource,
      state,
      client_id: clientId,
      redirect_uri: redirect,
      response_type: "code",
      code_challenge_method: "S256",
      code_challenge: yield* digest(verifier),
      scope: scopes.join(" "),
    }).toString();
    return { authorizationUrl: url.href };
  }, mapFailure);

  const callback: PortalGrant["Service"]["callback"] = (input) =>
    transaction(
      Effect.gen(function* () {
        if (
          !supported ||
          input.iss !== issuer ||
          !input.code ||
          input.code.length > 200 ||
          !/^[\w-]{43}$/u.test(input.state)
        )
          return yield* failure("denied");
        const now = yield* Clock.currentTimeMillis;
        const [row] = yield* db
          .select()
          .from(attempts)
          .where(
            and(
              eq(attempts.digest, yield* digest("state:" + input.state)),
              gt(attempts.expiresAtMs, now),
            ),
          )
          .for("update");
        if (!row) return yield* failure("expired");
        const pending = yield* open(row.userId, row.sealed, Attempt);
        const receipt = nonce();
        // No token exchange until the initiating relay account presents this one-use receipt.
        yield* db
          .update(attempts)
          .set({
            digest: yield* digest("receipt:" + receipt),
            sealed: yield* seal(row.userId, { ...pending, code: input.code }),
            expiresAtMs: now + 120_000,
          })
          .where(eq(attempts.userId, row.userId));
        return { scheme: pending.scheme, receipt };
      }),
    );

  const finish = Effect.fn("relay.portal.finish")(function* (userId: string, receipt: string) {
    if (!supported) return yield* failure("denied");
    // Exchange creates a live grant before verification or the database commit can fail.
    // Clean up only the new grant if we cannot adopt it, even on interruption.
    let discard = Effect.void;
    return yield* transaction(
      Effect.gen(function* () {
        const [row] = yield* db
          .delete(attempts)
          .where(
            and(
              eq(attempts.userId, userId),
              eq(attempts.digest, yield* digest("receipt:" + receipt)),
              gt(attempts.expiresAtMs, yield* Clock.currentTimeMillis),
            ),
          )
          .returning();
        if (!row) return yield* failure("expired");
        const pending = yield* open(userId, row.sealed, Attempt);
        if (!pending.code) return yield* failure("denied");
        const issued = yield* Effect.result(
          exchange(pending.clientId, {
            grant_type: "authorization_code",
            code: pending.code,
            code_verifier: pending.verifier,
            redirect_uri: redirect,
          }).pipe(
            Effect.flatMap((tokens) => {
              discard = revoke(pending.clientId, tokens.refresh_token).pipe(Effect.ignore);
              return verify(tokens, pending.clientId, userId);
            }),
          ),
        );
        if (Result.isFailure(issued)) return issued;
        const [old] = yield* db
          .select()
          .from(grants)
          .where(eq(grants.userId, userId))
          .for("update");
        if (old) {
          const previous = yield* openGrant(old);
          yield* revoke(previous.clientId, previous.refresh);
        }
        yield* store(userId, nonce(), issued.success);
        return issued;
      }),
    ).pipe(
      Effect.flatMap((issued) => (Result.isFailure(issued) ? issued.failure : Effect.void)),
      Effect.onError(() => discard),
    );
  });

  const finishRevocation = Effect.fnUntraced(function* (row: typeof grants.$inferSelect) {
    if (supported) {
      const previous = yield* openGrant(row);
      yield* revoke(previous.clientId, previous.refresh);
    }
    yield* db
      .delete(grants)
      .where(
        and(
          eq(grants.userId, row.userId),
          eq(grants.version, row.version),
          eq(grants.revoking, true),
        ),
      );
  }, mapFailure);

  // Stop all machines before contacting Nathan. A failed revocation stays disabled
  // for the next sweep, and completing it cannot delete a replacement grant.
  const remove = Effect.fn("relay.portal.remove")(function* (userId: string, version?: string) {
    if (version !== undefined && !supported) return yield* failure("denied");
    const row = yield* transaction(
      Effect.gen(function* () {
        yield* db.delete(attempts).where(eq(attempts.userId, userId));
        const [previous] = yield* db
          .update(grants)
          .set({ revoking: true })
          .where(
            and(
              eq(grants.userId, userId),
              version === undefined ? undefined : eq(grants.version, version),
            ),
          )
          .returning();
        if (!previous && version !== undefined) return yield* failure("disconnected");
        return previous;
      }),
    );
    if (row) yield* finishRevocation(row);
  });

  const credentials = Effect.fnUntraced(function* (userId: string, version: string) {
    if (!supported) return yield* failure("denied");
    const [row] = yield* db.select().from(grants).where(activeAccount(userId));
    if (!row || row.version !== version) return yield* failure("disconnected");
    const current = yield* openGrant(row);
    if (current.expiresAt > (yield* Clock.currentTimeMillis) + 30_000) return current;

    // The row lock serializes rotation across Worker isolates. Re-read after acquiring
    // the lock so waiters use the winner's token. Never hold it during an MCP tool call.
    const rotated = yield* transaction(
      Effect.gen(function* () {
        const [locked] = yield* db
          .select()
          .from(grants)
          .where(and(activeAccount(userId), eq(grants.version, row.version)))
          .for("update");
        if (!locked) return yield* failure("disconnected");
        const previous = yield* openGrant(locked);
        if (previous.expiresAt > (yield* Clock.currentTimeMillis) + 30_000)
          return Result.succeed(previous);
        const rotated = yield* Effect.result(
          exchange(previous.clientId, {
            grant_type: "refresh_token",
            refresh_token: previous.refresh,
          }),
        );
        if (Result.isFailure(rotated)) {
          if (rotated.failure.reason === "expired")
            yield* db.delete(grants).where(eq(grants.userId, userId));
          return Result.fail(rotated.failure);
        }
        const issued = yield* Effect.result(
          verify(rotated.success, previous.clientId, userId, previous.grantId),
        );
        if (Result.isSuccess(issued)) yield* store(userId, locked.version, issued.success);
        else if (issued.failure.reason === "unavailable") {
          // Rotation already succeeded. Retain only the new refresh credential for
          // another attempt, never authorizing a call with the unchecked token.
          yield* store(userId, locked.version, {
            ...previous,
            refresh: rotated.success.refresh_token,
            expiresAt: 0,
          });
        } else {
          yield* db.delete(grants).where(eq(grants.userId, userId));
        }
        return issued;
      }),
    );
    if (Result.isFailure(rotated)) return yield* rotated.failure;
    return rotated.success;
  }, mapFailure);

  return PortalGrant.of({
    endpoint: supported ? resource : null,
    begin,
    callback,
    finish,
    status: Effect.fn("relay.portal.status")(function* (userId) {
      if (!supported) return null;
      const [row] = yield* db
        .select({ version: grants.version })
        .from(grants)
        .where(activeAccount(userId));
      return row?.version ?? null;
    }, mapFailure),
    disconnect: remove,
    deleteAccount: remove,
    request: Effect.fn("relay.portal.request")(function* (userId, body, version) {
      const grant = yield* credentials(userId, version);
      return {
        grantId: grant.grantId,
        data: yield* post(resource, encodeJson(body), grant.access),
      };
    }),
    pruneExpired: Effect.gen(function* () {
      if (!supported) return;
      yield* db.delete(attempts).where(lte(attempts.expiresAtMs, yield* Clock.currentTimeMillis));
      const stalled = yield* db.select().from(grants).where(eq(grants.revoking, true)).limit(10);
      yield* Effect.forEach(stalled, finishRevocation, { concurrency: 2, discard: true });
    }).pipe(mapFailure),
  });
});
export const layer = Layer.effect(PortalGrant, make);
