import {
  type RelayEnrollmentAction,
  RelayEnrollmentError,
  type RelayEnrollmentFailure,
  type RelayEnrollmentState,
} from "@t3tools/contracts/relayEnrollment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as MachineKeys from "./MachineKeys.ts";
import * as RelayPortal from "./RelayPortal.ts";
import { type RelaySite, relaySite } from "./relaySites.ts";

const TYP = "relay-machine+jwt";
const SESSION_HOURS = 12;
// Gatekeeper refuses a message from its future, so each is dated a little early.
const BACKDATE_SECONDS = 5;
const CALL_SECONDS = 30;
const REQUEST_SECONDS = 600;
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * One switch for rollback requests and for looking up a lost one. It is not a setting: neither is
 * ever on without the other, and both stay off until the owner turns them on in a release.
 */
export const RollbackEnabled = Context.Reference<boolean>("t3/relayEnrollment/RollbackEnabled", {
  defaultValue: () => false,
});
/** The longest approval with a write tool for a key that another program could copy. */
const COPYABLE_KEY_WRITE_DAYS = 7;
const ROLLBACK_TOOLS = ["relay_rollback_request", "relay_call_status"];

// An allowlist, so a tool this version doesn't know counts as a write.
const READ_TOOLS: ReadonlySet<string> = new Set(["relay_release_plan", "relay_release_status"]);

const Identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/));
/** The reviewed values a machine enrolls with. T3 ships none, so enrollment is off until they are set. */
const Profile = Schema.Struct({
  /** Production must be named. Its addresses and tools are checked against that one installation. */
  stage: Schema.optionalKey(Schema.Literals(["staging", "production"])),
  origin: Schema.String,
  portalOrigin: Schema.optionalKey(Schema.String),
  subjectId: Schema.String.check(Schema.isPattern(/^principal:[^:\s]{1,256}:sub:[^:\s]{1,256}$/)),
  agentId: Identifier,
  workspaceId: Identifier,
  projectId: Identifier,
  accountId: Identifier,
  /** The Portal's and Runway's own clients for Gatekeeper's check, one each for the installation. */
  portalClientId: Identifier,
  directClientId: Identifier,
  /** The policy revision T3's pinned tools were reviewed with. Never read from the Portal. */
  revision: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  tools: Schema.Array(Identifier).check(Schema.isMinLength(1)),
  days: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
  /**
   * The one machine that may request staging releases with a copyable key. It holds that machine's
   * own ID, so the same setting on another machine allows nothing.
   */
  stagingWritesMachineId: Schema.optionalKey(Schema.String),
}).check(
  Schema.makeFilter(
    (profile) =>
      profile.portalClientId !== profile.directClientId && relaySite(profile) !== undefined,
  ),
);
const decodeProfile = Schema.decodeEffect(Schema.fromJsonString(Profile));

/** What an enrollment was approved for. Relay calls are signed with these, not with later settings. */
const Identity = Schema.Struct({
  person: Schema.String,
  agentId: Schema.String,
  signInClientId: Schema.String,
  signInGrantId: Schema.String,
  portalGrantId: Schema.String,
  directGrantId: Schema.String,
});

const RunwayIds = Schema.Struct({ directClientId: Identifier, directGrantId: Identifier });
const decodeRunwayIds = Schema.decodeUnknownEffect(RunwayIds);

const Stored = Schema.Struct({
  /** Runway holds this grant. T3 has no sign-in to Runway, so a person copies the IDs over. */
  runway: Schema.NullOr(RunwayIds),
  request: Schema.NullOr(
    Schema.Struct({
      kid: Schema.String,
      identity: Identity,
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
      identity: Identity,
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

/** Everything needed to sign a relay call, except the key. For the server only. */
export interface RelayGrant {
  readonly site: RelaySite;
  /** Writes this machine may sign although another program could copy its key. */
  readonly copyableKeyWrites: RelaySite["copyableKeyWrites"];
  readonly kid: string;
  readonly machineId: string;
  readonly sessionId: string;
  readonly tools: ReadonlyArray<string>;
  readonly person: string;
  readonly agentId: string;
  readonly signInClientId: string;
  readonly signInGrantId: string;
  readonly portalClientId: string;
  readonly portalGrantId: string;
  readonly directClientId: string;
  readonly directGrantId: string;
  readonly revision: string;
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
    /** The access and session a relay call is signed under. Fails with why there is none. */
    readonly grant: Effect.Effect<RelayGrant, RelayEnrollmentError>;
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
  const site = profile && relaySite(profile);
  if (profile === undefined || site === undefined) {
    return RelayEnrollment.of({
      get: Effect.succeed(null),
      act: Effect.fn("RelayEnrollment.act")(() => Effect.fail(fail("off"))),
      grant: Effect.fail(fail("off")),
    });
  }

  const keys = yield* MachineKeys.MachineKeys;
  const portal = yield* RelayPortal.RelayPortal;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const platform = yield* HostProcess.Platform;
  const machineId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId;
  const rollbackEnabled = yield* RollbackEnabled;
  const copyableKeyWrites =
    profile.stagingWritesMachineId === machineId && profile.days <= COPYABLE_KEY_WRITE_DAYS
      ? site.copyableKeyWrites
      : [];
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
        onNone: () =>
          Effect.succeed<Stored>({ runway: null, request: null, access: null, checkedAt: null }),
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
    kid: string,
    op: string,
    claims: Readonly<Record<string, unknown>>,
    seconds: number,
  ) {
    const issuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000) - BACKDATE_SECONDS;
    const jti = yield* random.uuidV4().pipe(Effect.mapError(() => fail("unavailable")));
    const expiresAt = issuedAt + seconds;
    const message = yield* keys.sign(kid, TYP, {
      iss: machineId,
      aud: audience,
      iat: issuedAt,
      exp: expiresAt,
      jti,
      stage: site.stage,
      op,
      ...claims,
    });
    return { message, expiresAt: expiresAt * 1000 };
  });

  const post = Effect.fn("RelayEnrollment.post")(function* <A>(
    message: Redacted.Redacted<string>,
    reply: Schema.ConstraintDecoder<A>,
  ) {
    const { status, date, body } = yield* http
      .execute(
        HttpClientRequest.post(audience).pipe(
          HttpClientRequest.bodyText(Redacted.value(message), "application/jose"),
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
    const { message } = yield* sign(kid, op, claims, CALL_SECONDS);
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
      ...state,
      request: null,
      access: {
        kid: request.kid,
        identity: request.identity,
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
    return yield* post(Redacted.make(request.message), EnrollReply).pipe(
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

    // The owner's rule: a key that another program could copy gets no write tool, except on the one
    // machine named for staging requests.
    const allowed = (tool: string) =>
      READ_TOOLS.has(tool) || copyableKeyWrites.some((write) => write === tool);
    if (!keys.createsHardwareBound && !profile.tools.every(allowed)) {
      return yield* fail("writesOff");
    }
    const { subjectId, agentId, workspaceId, projectId, accountId, tools, days } = profile;
    const rollbackTools = ROLLBACK_TOOLS.filter((tool) => tools.includes(tool)).length;
    if (rollbackTools > 0 && !(rollbackEnabled && rollbackTools === ROLLBACK_TOOLS.length)) {
      return yield* fail("rollbackOff");
    }
    // Without Runway's grant Gatekeeper would approve access that can't complete a call.
    if (state.runway?.directClientId !== profile.directClientId)
      return yield* fail("noRunwayGrant");
    const { directGrantId } = state.runway;
    const ids = yield* portal.enrollmentIds(site.portalOrigin);
    // The key and the message are both stored before anything is sent, so a crash can lose neither.
    const { kid, publicKey } = yield* keys.create(site.stage);
    const saved = yield* Effect.gen(function* () {
      const { message: signed, expiresAt } = yield* sign(
        kid,
        "enroll",
        {
          sub: subjectId,
          publicKey,
          agentId,
          workspaceId,
          projectId,
          accountId,
          tools,
          days,
          ...ids,
          directGrantId,
          ...(replaces === null ? {} : { replaces: replaces.kid }),
          ...(lostKey ? { lostKey: true } : {}),
        },
        REQUEST_SECONDS,
      );
      const message = Redacted.value(signed);
      return yield* save({
        ...state,
        request: {
          kid,
          identity: {
            person: subjectId,
            agentId,
            signInClientId: ids.signInClientId,
            signInGrantId: ids.signInGrantId,
            portalGrantId: ids.portalGrantId,
            directGrantId,
          },
          status: "pending",
          message,
          code: confirmationCode(yield* sha256(message)),
          codeMatches: true,
          delivered: false,
          expiresAt,
          kind: lostKey ? "lostKey" : replaces === null ? "new" : "renewal",
        },
      });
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

  const saveRunway = Effect.fn("RelayEnrollment.saveRunway")(function* (
    state: Stored,
    input: Readonly<Record<string, unknown>>,
  ) {
    const runway = yield* decodeRunwayIds(input).pipe(
      Effect.mapError(() => fail("runwayMismatch")),
    );
    if (runway.directClientId !== profile.directClientId) return yield* fail("runwayMismatch");
    return yield* save({ ...state, runway });
  });

  const actions: Record<
    Exclude<RelayEnrollmentAction["action"], "saveRunway">,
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
    runway,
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
      runwayGrantId: runway?.directGrantId ?? null,
      writesOff:
        site.stage === "production"
          ? "production"
          : keys.createsHardwareBound
            ? null
            : copyableKeyWrites.length > 0
              ? "stagingRequests"
              : platform === "darwin"
                ? "secureEnclave"
                : "platform",
      checkedAt,
    } satisfies RelayEnrollmentState;
  });

  const grant = Effect.gen(function* () {
    const access = yield* activeAccess(yield* load);
    if (access.keyMissing) return yield* fail("keyMissing");
    const { session } = access;
    if (session === null || session.expiresAt <= (yield* Clock.currentTimeMillis)) {
      return yield* fail("noSession");
    }
    return {
      ...access.identity,
      site,
      copyableKeyWrites,
      kid: access.kid,
      machineId,
      sessionId: session.id,
      tools: access.tools,
      portalClientId: profile.portalClientId,
      directClientId: profile.directClientId,
      revision: profile.revision,
    } satisfies RelayGrant;
  }).pipe(Effect.withSpan("RelayEnrollment.grant"));

  return RelayEnrollment.of({
    grant,
    get: load.pipe(Effect.flatMap(view), Effect.withSpan("RelayEnrollment.get")),
    act: Effect.fn("RelayEnrollment.act")(function* (input) {
      yield* Effect.annotateCurrentSpan({ "relay_enrollment.action": input.action });
      return yield* load.pipe(
        Effect.flatMap((state) =>
          input.action === "saveRunway" ? saveRunway(state, input) : actions[input.action](state),
        ),
        Effect.flatMap(view),
        oneAtATime.withPermits(1),
      );
    }),
  });
});

export const layer = Layer.effect(RelayEnrollment, make);
