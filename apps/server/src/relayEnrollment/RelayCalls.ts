import {
  type GmackoRelayConfirmation,
  type GmackoReleaseCallInput,
  type GmackoReleaseCallResult,
  GmackoReleaseInput,
  GmackoReleaseView,
  gmackoReleaseTools,
  RelayEnrollmentError,
} from "@t3tools/contracts";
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
import { RELAY_AUDIENCE, type RelayForm, relayRequestText } from "./relayRequest.ts";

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
      operationId: Schema.String,
      tool: Schema.String,
      /** When its Runway signature expires. Runway saves nothing for it after that. */
      expiresAt: Schema.Int,
    }),
  ),
);
const decodeSent = Schema.decodeEffect(SentWrites);
const encodeSent = Schema.encodeEffect(SentWrites);
// Runway's contract is closed: a field it does not define fails the call instead of being dropped.
const decodeView = Schema.decodeUnknownOption(GmackoReleaseView, { onExcessProperty: "error" });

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
  const oneWriteAtATime = yield* Semaphore.make(1);
  const plans = new Map<string, GmackoReleaseView>();
  const waiting = new Map<
    string,
    { readonly input: GmackoReleaseInput; readonly confirmation: GmackoRelayConfirmation }
  >();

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
  const forget = (operationId: string) =>
    changeSent((sent) => sent.filter((write) => write.operationId !== operationId));

  // The owner's rule: a key that another program could copy signs reads only.
  const requireWriteKey = Effect.fn("RelayCalls.requireWriteKey")(function* (
    kid: string,
    tool: Tool,
  ) {
    if (gmackoReleaseTools[tool].effect === "read") return;
    if (!(yield* keys.isHardwareBound(kid))) return yield* fail("writesOff");
  });

  const allowed = Effect.fn("RelayCalls.allowed")(function* (tool: Tool) {
    const grant = yield* enrollment.grant;
    yield* requireWriteKey(grant.kid, tool);
    if (!grant.tools.includes(tool)) return yield* fail("notAllowed");
    // A new sign-in to the Portal is another grant, and Gatekeeper would refuse the call.
    if ((yield* portal.clientId) !== grant.signInClientId) return yield* fail("ownPortal");
    return grant;
  });

  const sign = Effect.fn("RelayCalls.sign")(function* (
    grant: RelayEnrollment.RelayGrant,
    input: GmackoReleaseInput,
  ) {
    // Checked again here because no signature is made anywhere else.
    yield* requireWriteKey(grant.kid, input.tool);
    const issuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000) - BACKDATE_SECONDS;
    const expiresAt = issuedAt + LIFETIME_SECONDS;
    const one = Effect.fnUntraced(function* (form: RelayForm, clientId: string, grantId: string) {
      const text = relayRequestText({
        form,
        person: grant.person,
        revision: grant.revision,
        call: input,
      });
      return yield* keys.sign(grant.kid, "relay-call+jwt", {
        iss: grant.machineId,
        sub: grant.person,
        aud: RELAY_AUDIENCE,
        iat: issuedAt,
        exp: expiresAt,
        jti: yield* uuid,
        agentId: grant.agentId,
        sessionId: grant.sessionId,
        clientId,
        grantId,
        requestDigest: yield* digest
          .digestHex(Digest.sha256, new TextEncoder().encode(text))
          .pipe(Effect.mapError(() => fail("unavailable"))),
      });
    });
    return {
      assertions: {
        portal: yield* one("portal", grant.portalClientId, grant.portalGrantId),
        runway: yield* one("runway", grant.directClientId, grant.directGrantId),
      },
      expiresAt: expiresAt * 1000,
    };
  });

  const send = Effect.fn("RelayCalls.send")(function* (
    grant: RelayEnrollment.RelayGrant,
    input: GmackoReleaseInput,
    beforeSending: (expiresAt: number) => Effect.Effect<void, RelayEnrollmentError>,
  ) {
    const reply = yield* portal.call(
      { connection: input.connection, tool: input.tool, arguments: input.arguments },
      sign(grant, input).pipe(
        Effect.tap(({ expiresAt }) => beforeSending(expiresAt)),
        Effect.map(({ assertions }) => assertions),
      ),
    );
    const view = reply.isError
      ? undefined
      : Option.getOrUndefined(decodeView(reply.structuredContent));
    const now = yield* Clock.currentTimeMillis;
    // This machine may run as slow as a signature allows, so a fresh reply can look early.
    const latest = now + (LIFETIME_SECONDS - BACKDATE_SECONDS) * 1000;
    return view && answers(input, view) && view.observedAt <= latest ? view : undefined;
  });

  const read = Effect.fn("RelayCalls.read")(function* (input: GmackoReleaseInput) {
    if (gmackoReleaseTools[input.tool].effect !== "read") return yield* fail("confirmAgain");
    const grant = yield* allowed(input.tool);
    const release = yield* send(grant, input, () => Effect.void);
    if (release === undefined) {
      // Gatekeeper never explains a refused relay call. The enrollment endpoint names a wrong
      // clock or an ended enrollment.
      yield* enrollment.act({ action: "refresh" });
      yield* enrollment.grant;
      // Signing in again makes new grants, and the enrollment still names the old ones.
      const ids = yield* portal.enrollmentIds;
      return yield* fail(
        ids.signInGrantId === grant.signInGrantId && ids.portalGrantId === grant.portalGrantId
          ? "refused"
          : "signInChanged",
      );
    }
    if (input.tool === "relay_release_plan") {
      plans.delete(release.planDigest);
      plans.set(release.planDigest, release);
      if (plans.size > REMEMBERED_PLANS) plans.delete(plans.keys().next().value!);
    }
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
    if (sent !== undefined && settled) yield* forget(release.operationId);
    const unanswered = sent !== undefined && !settled;
    return {
      kind: "release",
      release,
      unanswered,
      nothingRequested,
      canRequest:
        input.tool === "relay_release_plan" &&
        !unanswered &&
        release.decision === "none" &&
        release.execution === "planned" &&
        release.delivery === "pending" &&
        grant.tools.includes("relay_release_request") &&
        (yield* keys.isHardwareBound(grant.kid)),
    } satisfies GmackoReleaseCallResult;
  });

  const prepare = Effect.fn("RelayCalls.prepare")(function* (input: GmackoReleaseInput) {
    const { effect } = gmackoReleaseTools[input.tool];
    if (effect === "read") return yield* fail("confirmAgain");
    // A lost rollback reply can't be looked up yet, so none is sent.
    if (input.tool === "relay_rollback_request") return yield* fail("rollbackOff");
    const grant = yield* allowed(input.tool);
    const known =
      input.tool === "relay_release_request" ? plans.get(input.arguments.planDigest) : undefined;
    const plan =
      input.tool === "relay_release_request" && known?.leg === input.arguments.leg
        ? known
        : undefined;
    const operationId =
      input.tool === "relay_release_reconcile" ? input.arguments.operationId : plan?.operationId;
    if (operationId === undefined) return yield* fail("planFirst");
    if ((yield* loadSent).some((write) => write.operationId === operationId)) {
      return yield* fail("alreadySent");
    }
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
      target: "gmacko-relay · staging",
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
    if ((yield* loadSent).some((write) => write.operationId === operationId)) {
      return yield* fail("alreadySent");
    }
    let recorded = false;
    const release = yield* send(grant, input, (expiresAt) =>
      changeSent((sent) => [...sent, { operationId, tool: input.tool, expiresAt }]).pipe(
        Effect.tap(() => Effect.sync(() => (recorded = true))),
      ),
    ).pipe(
      // Once recorded it may have been sent, whatever failed afterwards.
      Effect.catch((error) => (recorded ? Effect.undefined : Effect.fail(error))),
    );
    if (release === undefined) {
      return { kind: "unknown", operationId } satisfies GmackoReleaseCallResult;
    }
    yield* forget(operationId);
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
      // Checked here for every route, so a missing, extra or malformed value is never signed.
      const call = yield* decodeCall(input.call).pipe(Effect.mapError(() => fail("notAllowed")));
      return yield* input.action === "read" ? read(call) : prepare(call);
    }),
  });
});

export const layer = Layer.effect(RelayCalls, make);
