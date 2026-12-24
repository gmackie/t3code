import * as Schema from "effect/Schema";

import { NonNegativeInt } from "./baseSchemas.ts";

/** An open or refused request for relay access, as its machine last knew it. */
export const RelayEnrollmentRequest = Schema.Struct({
  status: Schema.Literals(["pending", "declined", "expired", "revoked"]),
  /** False until Gatekeeper confirms it received the request. */
  delivered: Schema.Boolean,
  /** Computed on the machine from the exact message it sent. */
  code: Schema.String,
  /** False when Gatekeeper answered with another code: nobody should approve this request. */
  codeMatches: Schema.Boolean,
  expiresAt: NonNegativeInt,
  kind: Schema.Literals(["new", "renewal", "lostKey"]),
});
export type RelayEnrollmentRequest = typeof RelayEnrollmentRequest.Type;

export const RelayEnrollmentAccess = Schema.Struct({
  status: Schema.Literals(["active", "expired", "revoked"]),
  tools: Schema.Array(Schema.String),
  validUntil: NonNegativeInt,
  renewFrom: NonNegativeInt,
  canRenew: Schema.Boolean,
  sessionExpiresAt: Schema.NullOr(NonNegativeInt),
  /** The key is gone from secure storage, so this machine can no longer use or revoke its access. */
  keyMissing: Schema.Boolean,
});
export type RelayEnrollmentAccess = typeof RelayEnrollmentAccess.Type;

/** `null` when this environment has no reviewed enrollment address. Never holds a key, message or session ID. */
export const RelayEnrollmentState = Schema.NullOr(
  Schema.Struct({
    machineId: Schema.String,
    request: Schema.NullOr(RelayEnrollmentRequest),
    access: Schema.NullOr(RelayEnrollmentAccess),
    /** Runway's grant for this person, as they copied it from Runway's page. Not a secret. */
    runwayGrantId: Schema.NullOr(Schema.String),
    /**
     * What limits this machine's writes. `stagingRequests` is the owner's exception for one machine.
     * The others mean read tools only: it is enrolled for production, its key isn't in the Mac's Secure Enclave, or its
     * system has no equivalent that T3 supports. `null` once the key can't be copied.
     */
    writesOff: Schema.NullOr(
      Schema.Literals(["production", "stagingRequests", "secureEnclave", "platform"]),
    ),
    checkedAt: Schema.NullOr(NonNegativeInt),
  }),
);
export type RelayEnrollmentState = typeof RelayEnrollmentState.Type;

export const RelayEnrollmentAction = Schema.Union([
  Schema.Struct({
    action: Schema.Literals([
      "refresh",
      "request",
      "replaceKey",
      "cancel",
      "openSession",
      "endSession",
      "revoke",
    ]),
  }),
  Schema.Struct({
    action: Schema.Literal("saveRunway"),
    directClientId: Schema.String.check(Schema.isMaxLength(128)),
    directGrantId: Schema.String.check(Schema.isMaxLength(128)),
  }),
]);
export type RelayEnrollmentAction = typeof RelayEnrollmentAction.Type;

export const RelayEnrollmentFailure = Schema.Literals([
  "off",
  "storage",
  "keyMissing",
  "offline",
  "clock",
  "refused",
  "late",
  "conflict",
  "unavailable",
  "tooEarly",
  "notActive",
  "ownPortal",
  "portalSignIn",
  "portalConsent",
  "portalUnavailable",
  "noRunwayGrant",
  "runwayMismatch",
  "signInChanged",
  "runwayChanged",
  "callRefused",
  "noSession",
  "notAllowed",
  "planFirst",
  "rollbackOff",
  "alreadySent",
  "alreadyRequested",
  "confirmAgain",
  "writesOff",
]);
export type RelayEnrollmentFailure = typeof RelayEnrollmentFailure.Type;

/**
 * Carries a reason and nothing else. The underlying failure may have touched the private key or a
 * signed message, so it is dropped where it happens instead of travelling as a `cause`.
 */
export class RelayEnrollmentError extends Schema.TaggedError<RelayEnrollmentError>()(
  "RelayEnrollmentError",
  { reason: RelayEnrollmentFailure },
) {
  override get message(): string {
    return `Relay enrollment failed: ${this.reason}.`;
  }
}
