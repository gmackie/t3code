import {
  type RelayEnrollmentAction,
  RelayEnrollmentError,
  type RelayEnrollmentFailure,
  type RelayEnrollmentState,
} from "@t3tools/contracts";
import { importRelayPrivateKey } from "@t3tools/shared/relayJwt";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Jwk from "effect/jose/Jwk";
import * as Jws from "effect/jose/Jws";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as MachineKeyStore from "./MachineKeyStore.ts";

const STAGE = "staging";
const TYP = "relay-machine+jwt";
const SESSION_HOURS = 12;
// Gatekeeper refuses a message from its future, so each is dated a little early.
const BACKDATE_SECONDS = 5;
const CALL_SECONDS = 30;
const REQUEST_SECONDS = 600;
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const Identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/));
/** The reviewed values a machine enrolls with. T3 ships none, so enrollment is off until they are set. */
const Profile = Schema.Struct({
  origin: Schema.String.check(
    Schema.isPattern(/^https:\/\/[a-z0-9][a-z0-9-]{0,50}-stg\.gmac\.io$/),
  ),
  subjectId: Schema.String.check(Schema.isPattern(/^principal:[^:\s]{1,256}:sub:[^:\s]{1,256}$/)),
  agentId: Identifier,
  workspaceId: Identifier,
  projectId: Identifier,
  accountId: Identifier,
  directGrantId: Schema.optionalKey(Identifier),
  portalGrantId: Schema.optionalKey(Identifier),
  gatewayGrantId: Schema.optionalKey(Identifier),
  tools: Schema.Array(Identifier).check(Schema.isMinLength(1)),
  days: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
}).check(
  Schema.makeFilter(
    ({ directGrantId, portalGrantId, gatewayGrantId }) =>
      (portalGrantId === undefined) === (gatewayGrantId === undefined) &&
      (directGrantId !== undefined || portalGrantId !== undefined),
  ),
);
const decodeProfile = Schema.decodeEffect(Schema.fromJsonString(Profile));

const Stored = Schema.Struct({
  request: Schema.NullOr(
    Schema.Struct({
      kid: Schema.String,
      status: Schema.Literals(["pending", "declined", "expired", "revoked"]),
      /** Kept so that a lost reply is retried with the same message, even after a restart. */
      message: Schema.String,
      code: Schema.String,
      codeMatches: Schema.Boolean,
      delivered: Schema.Boolean,
      expiresAt: Schema.Int,
      kind: Schema.Literals(["new", "renewal", "lostKey"]),
    }),
  ),
  access: Schema.NullOr(
    Schema.Struct({
      kid: Schema.String,
      status: Schema.Literals(["active", "expired", "revoked"]),
      tools: Schema.Array(Schema.String),
      validUntil: Schema.Int,
      renewFrom: Schema.Int,
      session: Schema.NullOr(Schema.Struct({ id: Schema.String, expiresAt: Schema.Int })),
      keyMissing: Schema.Boolean,
    }),
  ),
  checkedAt: Schema.NullOr(Schema.Int),
});
type Stored = typeof Stored.Type;
type StoredRequest = NonNullable<Stored["request"]>;
type StoredAccess = NonNullable<Stored["access"]>;
const StoredJson = Schema.fromJsonString(Stored);
const decodeStored = Schema.decodeEffect(StoredJson);
const encodeStored = Schema.encodeEffect(StoredJson);

const EnrollReply = Schema.Struct({ status: Schema.Literal("pending"), code: Schema.String });
const StatusReply = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("active"),
    tools: Schema.Array(Schema.String),
    validUntil: Schema.Int,
    renewFrom: Schema.Int,
  }),
  Schema.Struct({ status: Schema.Literals(["pending", "expired", "declined", "revoked"]) }),
]);
const SessionReply = Schema.Struct({ sessionId: Identifier, expiresAt: Schema.Int });
const EndReply = Schema.Struct({ ended: Schema.Literal(true) });
/** Set only when the signature is valid but the message is too old or from the future. */
const decodeTimeRefusal = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ reason: Schema.Literal("time") })),
);
const RevokeReply = Schema.Struct({ status: Schema.Literal("revoked") });

const fail = (reason: RelayEnrollmentFailure) => new RelayEnrollmentError({ reason });
const failsWith =
  (...reasons: ReadonlyArray<RelayEnrollmentFailure>) =>
  (error: RelayEnrollmentError) =>
    reasons.includes(error.reason);

/** The first 40 bits of the message's SHA-256, 5 bits a character. A person types it to approve. */
function confirmationCode(digestHex: string): string {
  const bits = BigInt(`0x${digestHex.slice(0, 10)}`);
  const characters = Array.from(
    { length: 8 },
    (_, index) => CODE_ALPHABET[Number((bits >> BigInt(35 - 5 * index)) & 31n)],
  ).join("");
  return `${characters.slice(0, 4)}-${characters.slice(4)}`;
}

/**
 * This machine's own relay enrollment: it asks, a person approves in Gatekeeper. Agents get no
 * tool for it, because enrolling a machine is that person's decision.
 */
export class RelayEnrollment extends Context.Service<
  RelayEnrollment,
  {
    /** The last known state. It signs and sends nothing. */
    readonly get: Effect.Effect<RelayEnrollmentState, RelayEnrollmentError>;
    readonly act: (
      input: RelayEnrollmentAction,
    ) => Effect.Effect<RelayEnrollmentState, RelayEnrollmentError>;
  }
>()("t3/relayEnrollment/RelayEnrollment") {}

const make = Effect.gen(function* () {
  const profile = yield* Config.String("T3CODE_RELAY_ENROLLMENT").pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.undefined,
        onSome: (json) =>
          decodeProfile(json).pipe(
            Effect.catch(() =>
              Effect.logWarning(
                "T3CODE_RELAY_ENROLLMENT is invalid. Relay enrollment stays off.",
              ).pipe(Effect.as(undefined)),
            ),
          ),
      }),
    ),
  );
  if (profile === undefined) {
    return RelayEnrollment.of({
      get: Effect.succeed(null),
      act: Effect.fn("RelayEnrollment.act")(() => Effect.fail(fail("off"))),
    });
  }

  const keys = yield* MachineKeyStore.MachineKeyStore;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const signature = yield* Signature.Signature;
  const machineId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId;
  const oneAtATime = yield* Semaphore.make(1);
  const audience = `${profile.origin}/machine/v1`;
  // One record per address, so changing it never overwrites keys another one still knows.
  const stateName = `relay-enrollment-${new URL(profile.origin).hostname}`;

  const sha256 = (text: string) =>
    digest
      .digestHex(Digest.sha256, new TextEncoder().encode(text))
      .pipe(Effect.mapError(() => fail("unavailable")));

  const load = secrets.get(stateName).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed<Stored>({ request: null, access: null, checkedAt: null }),
        onSome: (bytes) => decodeStored(new TextDecoder().decode(bytes)),
      }),
    ),
    Effect.mapError(() => fail("storage")),
  );
  const save = Effect.fn("RelayEnrollment.save")(
    function* (state: Stored) {
      const json = yield* encodeStored(state);
      yield* secrets.set(stateName, new TextEncoder().encode(json));
      return state;
    },
    Effect.mapError(() => fail("storage")),
    Effect.uninterruptible,
  );
  // A leftover key opens nothing once its enrollment has ended, so failing to delete it is not fatal.
  const discardKey = (kid: string) =>
    keys
      .remove(kid)
      .pipe(Effect.catch(() => Effect.logWarning("Could not delete an ended relay machine key.")));

  const sign = Effect.fn("RelayEnrollment.sign")(function* (
    key: Redacted.Redacted<string>,
    kid: string,
    op: string,
    claims: Readonly<Record<string, unknown>>,
    seconds: number,
  ) {
    const issuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000) - BACKDATE_SECONDS;
    const jti = yield* random.uuidV4().pipe(Effect.mapError(() => fail("unavailable")));
    const payload = {
      iss: machineId,
      aud: audience,
      iat: issuedAt,
      exp: issuedAt + seconds,
      jti,
      stage: STAGE,
      op,
      ...claims,
    };
    const message = yield* importRelayPrivateKey(Redacted.value(key)).pipe(
      Effect.flatMap((privateKey) =>
        Jws.sign(new TextEncoder().encode(JSON.stringify(payload)), privateKey, { typ: TYP, kid }),
      ),
      Effect.provideService(Signature.Signature, signature),
      Effect.mapError(() => fail("storage")),
    );
    return { message: Redacted.value(message), expiresAt: payload.exp * 1000 };
  });

  const post = Effect.fn("RelayEnrollment.post")(function* <A>(
    message: string,
    reply: Schema.ConstraintDecoder<A>,
  ) {
    const { status, date, body } = yield* http
      .execute(
        HttpClientRequest.post(audience).pipe(
          HttpClientRequest.bodyText(message, "application/jose"),
        ),
      )
      .pipe(
        Effect.flatMap((response) =>
          response.text.pipe(
            Effect.map((body) => ({
              status: response.status,
              date: response.headers.date,
              body,
            })),
          ),
        ),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.timeout("15 seconds"),
        Effect.mapError(() => fail("offline")),
      );
    if (status === 403) {
      if (Option.isNone(decodeTimeRefusal(body))) return yield* fail("refused");
      const ahead = date ? (yield* Clock.currentTimeMillis) - Date.parse(date) : 0;
      const wrongClock =
        ahead > BACKDATE_SECONDS * 1000 || ahead < (BACKDATE_SECONDS - CALL_SECONDS) * 1000;
      // A delayed message says nothing about the enrollment, so it must not pass for a refusal.
      return yield* fail(wrongClock ? "clock" : "late");
    }
    if (status === 409) return yield* fail("conflict");
    if (status < 200 || status > 299) return yield* fail("unavailable");
    return yield* Schema.decodeEffect(Schema.fromJsonString(reply))(body).pipe(
      Effect.mapError(() => fail("unavailable")),
    );
  });

  const call = Effect.fn("RelayEnrollment.call")(function* <A>(
    kid: string,
    op: "status" | "session.open" | "session.end" | "revoke",
    claims: Readonly<Record<string, unknown>>,
    reply: Schema.ConstraintDecoder<A>,
  ) {
    const key = yield* keys.get(kid);
    if (Option.isNone(key)) return yield* fail("keyMissing");
    const { message } = yield* sign(key.value, kid, op, claims, CALL_SECONDS);
    return yield* post(message, reply);
  });

  const endRequest = Effect.fn("RelayEnrollment.endRequest")(function* (
    state: Stored,
    request: StoredRequest,
    status: Exclude<StoredRequest["status"], "pending">,
  ) {
    const next = yield* save({ ...state, request: { ...request, status } });
    yield* discardKey(request.kid);
    return next;
  });

  const checkRequest = Effect.fn("RelayEnrollment.checkRequest")(function* (
    state: Stored,
    request: StoredRequest,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const reply = yield* call(request.kid, "status", {}, StatusReply).pipe(
      Effect.catchIf(
        (error) =>
          error.reason === "keyMissing" ||
          // Gatekeeper never stored it, and its message can no longer be sent.
          (error.reason === "refused" && !request.delivered && request.expiresAt <= now),
        () => Effect.succeed({ status: "expired" as const }),
      ),
    );
    if (reply.status === "pending") {
      return yield* save({ ...state, request: { ...request, delivered: true }, checkedAt: now });
    }
    if (reply.status !== "active") {
      return yield* endRequest({ ...state, checkedAt: now }, request, reply.status);
    }
    const { tools, validUntil, renewFrom } = reply;
    const next = yield* save({
      request: null,
      access: {
        kid: request.kid,
        status: "active",
        tools,
        validUntil,
        renewFrom,
        session: null,
        keyMissing: false,
      },
      checkedAt: now,
    });
    if (state.access !== null) yield* discardKey(state.access.kid);
    return next;
  });

  const settleRequest = Effect.fn("RelayEnrollment.settleRequest")(function* (state: Stored) {
    const { request } = state;
    if (request?.status !== "pending") return state;
    const now = yield* Clock.currentTimeMillis;
    if (request.delivered || request.expiresAt <= now) return yield* checkRequest(state, request);
    return yield* post(request.message, EnrollReply).pipe(
      Effect.flatMap(({ code }) =>
        save({
          ...state,
          request: { ...request, delivered: true, codeMatches: code === request.code },
          checkedAt: now,
        }),
      ),
      // The first copy may have arrived and been decided although its reply was lost.
      Effect.catchIf(failsWith("conflict"), (conflict) =>
        checkRequest(state, request).pipe(
          Effect.mapError((error) => (error.reason === "refused" ? conflict : error)),
        ),
      ),
    );
  });

  const settleAccess = Effect.fn("RelayEnrollment.settleAccess")(function* (state: Stored) {
    const { access } = state;
    if (access?.status !== "active") return state;
    const reply = yield* call(access.kid, "status", {}, StatusReply).pipe(
      Effect.tapError((error) =>
        error.reason === "keyMissing"
          ? save({ ...state, access: { ...access, keyMissing: true } })
          : Effect.void,
      ),
    );
    const checkedAt = yield* Clock.currentTimeMillis;
    if (reply.status === "active") {
      const { tools, validUntil, renewFrom } = reply;
      return yield* save({
        ...state,
        access: { ...access, tools, validUntil, renewFrom, keyMissing: false },
        checkedAt,
      });
    }
    if (reply.status !== "expired" && reply.status !== "revoked") return yield* fail("unavailable");
    const next = yield* save({
      ...state,
      access: { ...access, status: reply.status, session: null },
      checkedAt,
    });
    yield* discardKey(access.kid);
    return next;
  });

  const ask = Effect.fn("RelayEnrollment.ask")(function* (initial: Stored, lostKey: boolean) {
    let state = yield* settleRequest(initial);
    // Settling may have answered the question: it is open again, or a person already approved it.
    if (state.request?.status === "pending" || state.access?.kid !== initial.access?.kid) {
      return state;
    }
    state = yield* settleAccess(state).pipe(Effect.catchIf(failsWith("keyMissing"), () => load));
    const now = yield* Clock.currentTimeMillis;
    const { access } = state;
    // Only a person says a key is lost, and only while it is: it may just have come back.
    if (lostKey && !(access?.status === "active" && access.keyMissing)) return state;
    // Without its key the old enrollment can't be renewed, only replaced or revoked by a person.
    const replaces = access?.status === "active" && !access.keyMissing ? access : null;
    if (replaces !== null && now < replaces.renewFrom) return yield* fail("tooEarly");

    const pair = yield* Jwk.generateKeyPair({ algorithm: "EdDSA" }).pipe(
      Effect.flatMap((generated) =>
        Jwk.importPrivate(generated.privateKey, "EdDSA").pipe(
          Effect.flatMap((key) => Jwk.exportPkcs8(key, { format: "pem" })),
          Effect.map((privateKey) => ({ privateKey, jwk: generated.publicKey })),
        ),
      ),
      Effect.provideService(Signature.Signature, signature),
      Effect.mapError(() => fail("unavailable")),
    );
    if (pair.jwk.kty !== "OKP") return yield* fail("unavailable");
    const publicKey = pair.jwk.x;
    const kid = yield* sha256(`relay-machine/v1\n${STAGE}\n${publicKey}`);
    const { origin: _origin, subjectId, ...claims } = profile;
    const { message, expiresAt } = yield* sign(
      pair.privateKey,
      kid,
      "enroll",
      {
        ...claims,
        sub: subjectId,
        publicKey,
        ...(replaces === null ? {} : { replaces: replaces.kid }),
        ...(lostKey ? { lostKey: true } : {}),
      },
      REQUEST_SECONDS,
    );
    const code = confirmationCode(yield* sha256(message));
    // The key and the message are both stored before anything is sent, so a crash can lose neither.
    yield* keys.set(kid, pair.privateKey);
    const saved = yield* save({
      ...state,
      request: {
        kid,
        status: "pending",
        message,
        code,
        codeMatches: true,
        delivered: false,
        expiresAt,
        kind: lostKey ? "lostKey" : replaces === null ? "new" : "renewal",
      },
    }).pipe(Effect.tapError(() => discardKey(kid)));
    return yield* settleRequest(saved);
  });

  const cancel = Effect.fn("RelayEnrollment.cancel")(function* (initial: Stored) {
    const pending = initial.request;
    if (pending?.status !== "pending") return yield* save({ ...initial, request: null });
    // Never deliver an unsent request just to cancel it. A delivered one may have been approved.
    const state = pending.delivered ? yield* settleRequest(initial) : initial;
    if (state.request?.status !== "pending") return state;
    yield* call(pending.kid, "revoke", {}, RevokeReply).pipe(
      Effect.catchIf(
        (error) =>
          error.reason === "keyMissing" || (error.reason === "refused" && !pending.delivered),
        () => Effect.void,
      ),
    );
    const next = yield* save({ ...state, request: null });
    yield* discardKey(pending.kid);
    return next;
  });

  const activeAccess = Effect.fn("RelayEnrollment.activeAccess")(function* (state: Stored) {
    const { access } = state;
    if (access?.status !== "active" || access.validUntil <= (yield* Clock.currentTimeMillis)) {
      return yield* fail("notActive");
    }
    return access;
  });
  /** A refusal usually means a person ended the access, so find out before reporting it. */
  const orEnded = Effect.fn("RelayEnrollment.orEnded")(function* (
    state: Stored,
    operation: Effect.Effect<Stored, RelayEnrollmentError>,
  ) {
    return yield* operation.pipe(
      Effect.catchIf(failsWith("refused", "conflict"), (error) =>
        settleAccess(state).pipe(
          Effect.filterOrFail(
            (next) => next.access?.status !== "active",
            () => error,
          ),
        ),
      ),
    );
  });

  const openSession = Effect.fn("RelayEnrollment.openSession")(function* (state: Stored) {
    const access = yield* activeAccess(state);
    if (access.session !== null && access.session.expiresAt > (yield* Clock.currentTimeMillis)) {
      return state;
    }
    return yield* orEnded(
      state,
      call(access.kid, "session.open", { hours: SESSION_HOURS }, SessionReply).pipe(
        Effect.flatMap(({ sessionId, expiresAt }) =>
          save({ ...state, access: { ...access, session: { id: sessionId, expiresAt } } }),
        ),
      ),
    );
  });

  const endSession = Effect.fn("RelayEnrollment.endSession")(function* (state: Stored) {
    const access = yield* activeAccess(state);
    if (access.session === null) return state;
    return yield* orEnded(
      state,
      call(access.kid, "session.end", { sessionId: access.session.id }, EndReply).pipe(
        Effect.andThen(save({ ...state, access: { ...access, session: null } })),
      ),
    );
  });

  const revoke = Effect.fn("RelayEnrollment.revoke")(function* (state: Stored) {
    const access = yield* activeAccess(state);
    yield* call(access.kid, "revoke", {}, RevokeReply);
    const revoked: StoredAccess = { ...access, status: "revoked", session: null };
    const next = yield* save({ ...state, access: revoked });
    yield* discardKey(access.kid);
    // An open renewal can't be approved without the key it replaces. Withdraw it when possible.
    return next.request?.status === "pending"
      ? yield* cancel(next).pipe(Effect.orElseSucceed(() => next))
      : next;
  });

  const actions: Record<
    RelayEnrollmentAction["action"],
    (state: Stored) => Effect.Effect<Stored, RelayEnrollmentError>
  > = {
    refresh: (state) => settleRequest(state).pipe(Effect.flatMap(settleAccess)),
    request: (state) => ask(state, false),
    replaceKey: (state) => ask(state, true),
    cancel,
    openSession,
    endSession,
    revoke,
  };

  const view = Effect.fn("RelayEnrollment.view")(function* ({
    request,
    access,
    checkedAt,
  }: Stored) {
    const now = yield* Clock.currentTimeMillis;
    return {
      machineId,
      request: request && {
        status: request.status,
        delivered: request.delivered,
        code: request.code,
        codeMatches: request.codeMatches,
        expiresAt: request.expiresAt,
        kind: request.kind,
      },
      access: access && {
        status: access.status === "active" && access.validUntil <= now ? "expired" : access.status,
        tools: access.tools,
        validUntil: access.validUntil,
        renewFrom: access.renewFrom,
        canRenew: access.renewFrom <= now,
        sessionExpiresAt:
          access.session !== null && access.session.expiresAt > now
            ? access.session.expiresAt
            : null,
        keyMissing: access.keyMissing,
      },
      checkedAt,
    } satisfies RelayEnrollmentState;
  });

  return RelayEnrollment.of({
    get: load.pipe(Effect.flatMap(view), Effect.withSpan("RelayEnrollment.get")),
    act: Effect.fn("RelayEnrollment.act")(function* ({ action }) {
      yield* Effect.annotateCurrentSpan({ "relay_enrollment.action": action });
      return yield* load.pipe(
        Effect.flatMap(actions[action]),
        Effect.flatMap(view),
        oneAtATime.withPermits(1),
      );
    }),
  });
});

export const layer = Layer.effect(RelayEnrollment, make);
