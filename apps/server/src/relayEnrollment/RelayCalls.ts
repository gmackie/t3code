import {
  type GmackoRelayConfirmation,
  type GmackoReleaseCallInput,
  type GmackoReleaseCallResult,
  GmackoReleaseInput,
  GmackoRelayCallStatus,
  GmackoReleaseView,
  gmackoReleaseTools,
} from "@t3tools/contracts/gmackoRelease";
import { RelayEnrollmentError } from "@t3tools/contracts/relayEnrollment";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as MachineKeys from "./MachineKeys.ts";
import * as RelayEnrollment from "./RelayEnrollment.ts";
import * as RelayPortal from "./RelayPortal.ts";
import { relayCallIdText, type RelayForm, relayRequestText } from "./relayRequest.ts";

const BACKDATE_SECONDS = 5;
const LIFETIME_SECONDS = 30;
const CONFIRM_WITHIN_MS = 2 * 60_000;
const REMEMBERED_PLANS = 50;
const SENT_FILE = "relay-sent-writes";

type Tool = GmackoReleaseInput["tool"];

/** A write that was sent and not answered. It holds no signature. */
const SentWrites = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      /** Names the one Runway signature this write was sent with, for `relay_call_status`. */
      callId: Schema.String,
      tool: Schema.String,
      /** What must not be asked for again while this is unanswered. */
      target: Schema.String,
      operationId: Schema.NullOr(Schema.String),
      /** When its Runway signature expires. Runway saves nothing for it after that. */
      expiresAt: Schema.Int,
    }),
  ),
);
const decodeSent = Schema.decodeEffect(SentWrites);
const encodeSent = Schema.encodeEffect(SentWrites);
// Runway's contract is closed: a field it does not define fails the call instead of being dropped.
const decodeView = Schema.decodeUnknownOption(GmackoReleaseView, { onExcessProperty: "error" });

const decodeCallStatus = Schema.decodeUnknownOption(GmackoRelayCallStatus, {
  onExcessProperty: "error",
});
/** The Portal's one exact shape for a refusal. Every other failure means unknown. */
const isRefusal = (reply: RelayPortal.RelayPortalReply) =>
  reply.isError && Option.isSome(decodeRefusal(reply.structuredContent));
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.Struct({ outcome: Schema.Literal("refused") }),
  { onExcessProperty: "error" },
);
const canStillAsk = (view: GmackoReleaseView) =>
  view.decision === "none" && view.execution === "planned" && view.delivery === "pending";
const targetOf = (input: GmackoReleaseInput, operationId: string | null) =>
  input.tool === "relay_rollback_request"
    ? `rollback:${input.arguments.deploymentId}:${input.arguments.versionId}`
    : (operationId ?? "");

const decodeCall = Schema.decodeUnknownEffect(GmackoReleaseInput, { onExcessProperty: "error" });

const fail = (reason: RelayEnrollmentError["reason"]) => new RelayEnrollmentError({ reason });

function answers(input: GmackoReleaseInput, view: GmackoReleaseView) {
  switch (input.tool) {
    case "relay_release_plan":
      return view.mergeSha === input.arguments.mergeSha && view.leg !== "rollback";
    case "relay_release_request":
      return view.planDigest === input.arguments.planDigest && view.leg === input.arguments.leg;
    case "relay_rollback_request":
      return view.leg === "rollback";
    case "relay_release_reconcile":
    case "relay_release_status":
      return view.operationId === input.arguments.operationId;
    case "relay_call_status":
      return false;
  }
}

/**
 * Relay calls signed by this machine. T3 builds each request from its own pinned tools and the
 * values it enrolled with, so nothing the Portal says at call time is signed.
 */
export class RelayCalls extends Context.Service<
  RelayCalls,
  {
    /**
     * `read` answers at once. `prepare` only returns what a person must be shown, and `confirm`
     * sends exactly that, once. Callers pass `confirm` a person's answer, never their own.
     */
    readonly run: (
      input: GmackoReleaseCallInput,
    ) => Effect.Effect<GmackoReleaseCallResult, RelayEnrollmentError>;
  }
>()("t3/relayEnrollment/RelayCalls") {}

const make = Effect.gen(function* () {
  const enrollment = yield* RelayEnrollment.RelayEnrollment;
  const portal = yield* RelayPortal.RelayPortal;
  const keys = yield* MachineKeys.MachineKeys;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const rollbackEnabled = yield* RelayEnrollment.RollbackEnabled;
  const oneWriteAtATime = yield* Semaphore.make(1);
  /** The last thing Runway said about each operation read here, by operation ID. */
  const plans = new Map<string, GmackoReleaseView>();
  const waiting = new Map<
    string,
    { readonly input: GmackoReleaseInput; readonly confirmation: GmackoRelayConfirmation }
  >();

  const remember = (view: GmackoReleaseView, isPlan: boolean) => {
    const known = plans.get(view.operationId);
    // Only a plan a person or agent read can be requested.
    if (!isPlan && !known) return;
    if (isPlan) plans.delete(view.operationId);
    // A decision is never taken back, so a reply without one was only late.
    const late = known && known.decision !== "none" && view.decision === "none";
    plans.set(view.operationId, late ? known : view);
    if (plans.size > REMEMBERED_PLANS) plans.delete(plans.keys().next().value!);
  };

  const uuid = random.uuidV4().pipe(Effect.mapError(() => fail("unavailable")));
  const loadSent = secrets.get(SENT_FILE).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed([]),
        onSome: (bytes) => decodeSent(new TextDecoder().decode(bytes)),
      }),
    ),
    Effect.mapError(() => fail("storage")),
  );
  const changeSent = Effect.fn("RelayCalls.changeSent")(
    function* (change: (sent: typeof SentWrites.Type) => typeof SentWrites.Type) {
      const json = yield* encodeSent(change(yield* loadSent));
      yield* secrets.set(SENT_FILE, new TextEncoder().encode(json));
    },
    Effect.mapError(() => fail("storage")),
    Effect.uninterruptible,
  );
  const forget = (callId: string) =>
    changeSent((sent) => sent.filter((write) => write.callId !== callId));

  // The owner's rule: a key that another program could copy signs reads only, except the writes
  // allowed for the one machine named for staging.
  const canWrite = (grant: RelayEnrollment.RelayGrant, tool: Tool) =>
    grant.copyableKeyWrites.includes(tool) ? Effect.succeed(true) : keys.isHardwareBound(grant.kid);
  const requireWriteKey = Effect.fn("RelayCalls.requireWriteKey")(function* (
    grant: RelayEnrollment.RelayGrant,
    tool: Tool,
  ) {
    if (gmackoReleaseTools[tool].effect === "read") return;
    if (!(yield* canWrite(grant, tool))) return yield* fail("writesOff");
  });

  const allowed = Effect.fn("RelayCalls.allowed")(function* (tool: Tool) {
    if (!rollbackEnabled && (tool === "relay_rollback_request" || tool === "relay_call_status")) {
      return yield* fail("rollbackOff");
    }
    const grant = yield* enrollment.grant;
    if (grant.site.tools[tool] === undefined) return yield* fail("notAllowed");
    yield* requireWriteKey(grant, tool);
    if (!grant.tools.includes(tool)) return yield* fail("notAllowed");
    // A new sign-in to the Portal is another grant, and Gatekeeper would refuse the call.
    if ((yield* portal.clientId(grant.site.portalOrigin)) !== grant.signInClientId)
      return yield* fail("ownPortal");
    return grant;
  });

  const sign = Effect.fn("RelayCalls.sign")(function* (
    grant: RelayEnrollment.RelayGrant,
    input: GmackoReleaseInput,
  ) {
    // Checked again here because no signature is made anywhere else.
    yield* requireWriteKey(grant, input.tool);
    const issuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000) - BACKDATE_SECONDS;
    const expiresAt = issuedAt + LIFETIME_SECONDS;
    const sha256 = (text: string) =>
      digest
        .digestHex(Digest.sha256, new TextEncoder().encode(text))
        .pipe(Effect.mapError(() => fail("unavailable")));
    const one = Effect.fnUntraced(function* (
      form: RelayForm,
      jti: string,
      clientId: string,
      grantId: string,
    ) {
      const text = relayRequestText({
        site: grant.site,
        form,
        person: grant.person,
        revision: grant.revision,
        call: input,
      });
      if (text === undefined) return yield* fail("notAllowed");
      return yield* keys.sign(grant.kid, "relay-call+jwt", {
        iss: grant.machineId,
        sub: grant.person,
        aud: grant.site.audience,
        iat: issuedAt,
        exp: expiresAt,
        jti,
        agentId: grant.agentId,
        sessionId: grant.sessionId,
        clientId,
        grantId,
        requestDigest: yield* sha256(text),
      });
    });
    const runwayId = yield* uuid;
    return {
      callId: yield* sha256(relayCallIdText(grant.kid, runwayId)),
      assertions: {
        portal: yield* one("portal", yield* uuid, grant.portalClientId, grant.portalGrantId),
        runway: yield* one("runway", runwayId, grant.directClientId, grant.directGrantId),
      },
      expiresAt: expiresAt * 1000,
    };
  });

  const send = Effect.fn("RelayCalls.send")(function* (
    grant: RelayEnrollment.RelayGrant,
    input: GmackoReleaseInput,
    beforeSending: (sent: {
      readonly callId: string;
      readonly expiresAt: number;
    }) => Effect.Effect<void, RelayEnrollmentError>,
  ) {
    return yield* portal.call(
      grant.site.portalOrigin,
      { connection: input.connection, tool: input.tool, arguments: input.arguments },
      sign(grant, input).pipe(
        Effect.tap(({ callId, expiresAt }) => beforeSending({ callId, expiresAt })),
        Effect.map(({ assertions }) => assertions),
      ),
    );
  });

  // This machine may run as slow as a signature allows, so a fresh reply can look early.
  const isFresh = Effect.fn("RelayCalls.isFresh")(function* (observedAt: number) {
    const now = yield* Clock.currentTimeMillis;
    return observedAt <= now + (LIFETIME_SECONDS - BACKDATE_SECONDS) * 1000;
  });
  const releaseIn = Effect.fn("RelayCalls.releaseIn")(function* (
    grant: RelayEnrollment.RelayGrant,
    input: GmackoReleaseInput,
    reply: RelayPortal.RelayPortalReply,
  ) {
    if (reply.isError) return undefined;
    const view = Option.getOrUndefined(decodeView(reply.structuredContent));
    return view?.stage === grant.site.stage &&
      answers(input, view) &&
      (yield* isFresh(view.observedAt))
      ? view
      : undefined;
  });

  /** Why a read got no answer. The Portal never says, so ask the places that do. */
  const explain = Effect.fn("RelayCalls.explain")(function* (
    grant: RelayEnrollment.RelayGrant,
    reply: RelayPortal.RelayPortalReply,
  ) {
    if (!isRefusal(reply)) return yield* fail("portalUnavailable");
    // The enrollment endpoint names a wrong clock or an ended enrollment.
    const state = yield* enrollment.act({ action: "refresh" });
    yield* enrollment.grant;
    // Signing in again makes new grants, and the enrollment still names the old ones.
    const ids = yield* portal.enrollmentIds(grant.site.portalOrigin);
    if (ids.signInGrantId !== grant.signInGrantId || ids.portalGrantId !== grant.portalGrantId) {
      return yield* fail("signInChanged");
    }
    // Only the ID a person saved can show that Runway was connected again. The refusal itself looks
    // the same as for a disconnected Runway or a removed tool.
    const saved = state?.runwayGrantId ?? null;
    return yield* fail(
      saved !== null && saved !== grant.directGrantId ? "runwayChanged" : "callRefused",
    );
  });

  const readCall = Effect.fn("RelayCalls.readCall")(function* (
    input: Extract<GmackoReleaseInput, { tool: "relay_call_status" }>,
  ) {
    const grant = yield* allowed(input.tool);
    const reply = yield* send(grant, input, () => Effect.void);
    const call = reply.isError
      ? undefined
      : Option.getOrUndefined(decodeCallStatus(reply.structuredContent));
    if (!call || call.callId !== input.arguments.callId || !(yield* isFresh(call.observedAt))) {
      return yield* explain(grant, reply);
    }
    const sent = (yield* loadSent).find((write) => write.callId === call.callId);
    // The same rule as for a release, by Runway's clock only.
    const nothingRequested =
      sent !== undefined && call.observedAt > sent.expiresAt && call.outcome !== "recorded";
    // Once it names an operation, that operation's own status takes over.
    if (sent !== undefined && (nothingRequested || call.operationId !== null)) {
      yield* forget(call.callId);
    }
    return { kind: "call", call, nothingRequested } satisfies GmackoReleaseCallResult;
  });

  const read = Effect.fn("RelayCalls.read")(function* (input: GmackoReleaseInput) {
    if (gmackoReleaseTools[input.tool].effect !== "read") return yield* fail("confirmAgain");
    if (input.tool === "relay_call_status") return yield* readCall(input);
    const grant = yield* allowed(input.tool);
    const reply = yield* send(grant, input, () => Effect.void);
    const release = yield* releaseIn(grant, input, reply);
    if (release === undefined) return yield* explain(grant, reply);
    remember(release, input.tool === "relay_release_plan");
    const sent = (yield* loadSent).find((write) => write.operationId === release.operationId);
    // Runway saves a request only before its signature expires by Runway's clock, so only a reply
    // observed after that is final. This machine's clock never decides it.
    const final = sent !== undefined && release.observedAt > sent.expiresAt;
    const requested = sent?.tool === "relay_release_request";
    const nothingRequested =
      final &&
      requested &&
      input.tool === "relay_release_status" &&
      release.decision === "none" &&
      release.execution === "planned";
    const settled = nothingRequested || (requested ? release.decision !== "none" : final);
    if (sent !== undefined && settled) yield* forget(sent.callId);
    const unanswered = sent !== undefined && !settled;
    return {
      kind: "release",
      release,
      unanswered,
      nothingRequested,
      canRequest:
        input.tool === "relay_release_plan" &&
        !unanswered &&
        canStillAsk(plans.get(release.operationId) ?? release) &&
        grant.tools.includes("relay_release_request") &&
        grant.site.tools.relay_release_request !== undefined &&
        (yield* canWrite(grant, "relay_release_request")),
    } satisfies GmackoReleaseCallResult;
  });

  const prepare = Effect.fn("RelayCalls.prepare")(function* (input: GmackoReleaseInput) {
    const { effect } = gmackoReleaseTools[input.tool];
    if (effect === "read") return yield* fail("confirmAgain");
    const grant = yield* allowed(input.tool);
    const plan =
      input.tool === "relay_release_request"
        ? [...plans.values()].findLast(
            ({ planDigest, leg }) =>
              planDigest === input.arguments.planDigest && leg === input.arguments.leg,
          )
        : undefined;
    const operationId =
      input.tool === "relay_release_reconcile"
        ? input.arguments.operationId
        : (plan?.operationId ?? null);
    if (operationId === null && input.tool !== "relay_rollback_request") {
      return yield* fail("planFirst");
    }
    const target = targetOf(input, operationId);
    if ((yield* loadSent).some((write) => write.target === target)) {
      return yield* fail("alreadySent");
    }
    if (plan && !canStillAsk(plan)) return yield* fail("alreadyRequested");
    const now = yield* Clock.currentTimeMillis;
    for (const [id, { confirmation }] of waiting) {
      if (confirmation.expiresAt <= now) waiting.delete(id);
    }
    const confirmation: GmackoRelayConfirmation = {
      id: yield* uuid,
      tool: input.tool,
      effect,
      values: Object.entries(input.arguments).map(([name, value]) => ({ name, value })),
      operationId,
      mergeSha: plan?.mergeSha ?? null,
      machineId: grant.machineId,
      target: `gmacko-relay · ${grant.site.stage}`,
      revision: grant.revision,
      expiresAt: now + CONFIRM_WITHIN_MS,
    };
    waiting.set(confirmation.id, { input, confirmation });
    return { kind: "confirm", confirmation } satisfies GmackoReleaseCallResult;
  });

  const confirm = Effect.fn("RelayCalls.confirm")(function* (id: string) {
    const prepared = waiting.get(id);
    waiting.delete(id);
    if (!prepared || prepared.confirmation.expiresAt <= (yield* Clock.currentTimeMillis)) {
      return yield* fail("confirmAgain");
    }
    const { input, confirmation } = prepared;
    const { operationId } = confirmation;
    const grant = yield* allowed(input.tool);
    if (grant.revision !== confirmation.revision) return yield* fail("confirmAgain");
    const target = targetOf(input, operationId);
    if ((yield* loadSent).some((write) => write.target === target)) {
      return yield* fail("alreadySent");
    }
    if (input.tool === "relay_release_request") {
      // Another client or an agent may have asked since this was prepared.
      const plan = plans.get(operationId ?? "");
      if (!plan) return yield* fail("planFirst");
      if (!canStillAsk(plan)) return yield* fail("alreadyRequested");
    }
    let recorded: string | undefined;
    const reply = yield* send(grant, input, (sent) =>
      changeSent((writes) => [...writes, { ...sent, tool: input.tool, target, operationId }]).pipe(
        Effect.tap(() => Effect.sync(() => (recorded = sent.callId))),
      ),
    ).pipe(
      // Once recorded it may have been sent, whatever failed afterwards.
      Effect.catch((error) => (recorded ? Effect.undefined : Effect.fail(error))),
    );
    if (recorded === undefined) return yield* fail("unavailable");
    const release = reply && (yield* releaseIn(grant, input, reply));
    // A refusal is only the Portal's word: it could still deliver a copy until the signature ends.
    if (release === undefined) {
      return { kind: "unknown", operationId, callId: recorded } satisfies GmackoReleaseCallResult;
    }
    // The answer is known, so a record that can't be cleared must not read as a write that failed.
    yield* forget(recorded).pipe(Effect.ignore);
    remember(release, false);
    // Runway answered this request, so whatever it said, a new one needs a new look at the plan.
    if (input.tool === "relay_release_request" && canStillAsk(release)) {
      plans.delete(release.operationId);
    }
    return {
      kind: "release",
      release,
      unanswered: false,
      nothingRequested: false,
      canRequest: false,
    } satisfies GmackoReleaseCallResult;
  }, oneWriteAtATime.withPermits(1));

  return RelayCalls.of({
    run: Effect.fn("RelayCalls.run")(function* (input) {
      if (input.action === "confirm") return yield* confirm(input.id);
      if (input.action === "lookup") {
        const { site } = yield* enrollment.grant;
        return yield* read({
          connection: "runway",
          tool: "relay_release_plan",
          arguments: { mergeSha: input.mergeSha, stage: site.stage },
        });
      }
      // Checked here for every route, so a missing, extra or malformed value is never signed.
      const call = yield* decodeCall(input.call).pipe(Effect.mapError(() => fail("notAllowed")));
      return yield* input.action === "read" ? read(call) : prepare(call);
    }),
  });
});

export const layer = Layer.effect(RelayCalls, make);
