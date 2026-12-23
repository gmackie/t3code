import * as Schema from "effect/Schema";

import { NonNegativeInt } from "./baseSchemas.ts";

const callIdPattern = /^[0-9a-f]{64}$/;
const merge = /^[0-9a-f]{40}$/;
const operation = /^operation:relay-[0-9a-f]{64}:(upload|promote|rollback):1$/;
const digest = /^sha256:[0-9a-f]{64}$/;
const retained = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const mergeSha = Schema.String.check(Schema.isPattern(merge));
const operationId = Schema.String.check(Schema.isPattern(operation));
const planDigest = Schema.String.check(Schema.isPattern(digest));
const retainedId = Schema.String.check(Schema.isPattern(retained));
const callId = Schema.String.check(Schema.isPattern(callIdPattern));
const stages = ["staging", "production"] as const;
const stage = Schema.Literals(stages);

function call<const Name extends string, Fields extends Schema.Struct.Fields>(
  name: Name,
  fields: Fields,
) {
  return Schema.Struct({
    connection: Schema.Literal("runway"),
    tool: Schema.Literal(name),
    arguments: Schema.Struct(fields),
  });
}

export const GmackoReleaseInput = Schema.Union([
  call("relay_release_plan", { mergeSha, stage }),
  call("relay_release_status", { operationId }),
  call("relay_release_request", { planDigest, leg: Schema.Literals(["upload", "promote"]) }),
  call("relay_release_reconcile", { operationId }),
  call("relay_rollback_request", { deploymentId: retainedId, versionId: retainedId }),
  call("relay_call_status", { callId }),
]);
export type GmackoReleaseInput = typeof GmackoReleaseInput.Type;

const field = (pattern: RegExp) => ({ type: "string", pattern: pattern.source });
export const gmackoReleaseTools = {
  relay_release_plan: {
    effect: "read",
    properties: { mergeSha: field(merge), stage: { type: "string", enum: stages } },
  },
  relay_release_status: { effect: "read", properties: { operationId: field(operation) } },
  relay_release_request: {
    effect: "write",
    properties: { planDigest: field(digest), leg: { enum: ["upload", "promote"] } },
  },
  relay_release_reconcile: { effect: "write", properties: { operationId: field(operation) } },
  relay_rollback_request: {
    effect: "destructive",
    properties: { deploymentId: field(retained), versionId: field(retained) },
  },
  relay_call_status: { effect: "read", properties: { callId: field(callIdPattern) } },
} as const satisfies Record<GmackoReleaseInput["tool"], { effect: string; properties: object }>;

export const GmackoReleaseView = Schema.Struct({
  operationId,
  planDigest,
  mergeSha,
  stage,
  leg: Schema.Literals(["upload", "promote", "rollback"]),
  revision: NonNegativeInt,
  observedAt: Schema.Int.check(Schema.isGreaterThan(0)),
  decision: Schema.Literals(["none", "pending", "approved", "denied", "expired", "unknown"]),
  execution: Schema.Literals(["planned", "pending", "unknown", "failed", "healthy"]),
  delivery: Schema.Literals(["pending", "confirmed", "unknown"]),
  reviewRequestId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^rwc_[0-9a-f]{64}$/))),
  /** With `versionId`, a version a person can ask to restore. The Portal could show false ones. */
  deploymentId: Schema.optionalKey(retainedId),
  versionId: Schema.optionalKey(retainedId),
  /** Verify confirmed the older version can be restored. Until then it is still being checked. */
  compatible: Schema.optionalKey(Schema.Literal(true)),
}).check(
  Schema.makeFilter(
    (view) =>
      view.operationId.endsWith(`:${view.leg}:1`) &&
      (view.reviewRequestId === undefined || view.decision === "pending") &&
      (view.deploymentId === undefined) === (view.versionId === undefined) &&
      (view.deploymentId === undefined ||
        (view.leg !== "upload" && view.execution === "healthy")) &&
      (view.compatible === undefined || view.leg === "rollback"),
  ),
);
export type GmackoReleaseView = typeof GmackoReleaseView.Type;

/** What became of one signed call. The only way to find a rollback whose reply was lost. */
export const GmackoRelayCallStatus = Schema.Struct({
  callId,
  outcome: Schema.Literals(["not-recorded", "recorded", "failed"]),
  operationId: Schema.NullOr(operationId),
  observedAt: Schema.Int.check(Schema.isGreaterThan(0)),
}).check(
  Schema.makeFilter(
    ({ outcome, operationId: id }) =>
      id === null || (outcome === "recorded" && id.endsWith(":rollback:1")),
  ),
);
export type GmackoRelayCallStatus = typeof GmackoRelayCallStatus.Type;

/** What a person must see before a write is signed. The server sends exactly this, once. */
export const GmackoRelayConfirmation = Schema.Struct({
  id: Schema.String,
  tool: Schema.String,
  effect: Schema.Literals(["write", "destructive"]),
  values: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
  /** `null` for a rollback: Runway names its operation only in the reply. */
  operationId: Schema.NullOr(operationId),
  /** From the plan the Portal returned. T3 can't check that it belongs to the plan's digest. */
  mergeSha: Schema.NullOr(mergeSha),
  machineId: Schema.String,
  target: Schema.String,
  revision: Schema.String,
  expiresAt: NonNegativeInt,
});
export type GmackoRelayConfirmation = typeof GmackoRelayConfirmation.Type;

export const GmackoReleaseCallInput = Schema.Union([
  /** Reads the plan for a merge, in the stage this machine is enrolled for. */
  Schema.Struct({ action: Schema.Literal("lookup"), mergeSha }),
  Schema.Struct({ action: Schema.Literal("read"), call: GmackoReleaseInput }),
  Schema.Struct({ action: Schema.Literal("prepare"), call: GmackoReleaseInput }),
  Schema.Struct({ action: Schema.Literal("confirm"), id: Schema.String }),
]);
export type GmackoReleaseCallInput = typeof GmackoReleaseCallInput.Type;

export const GmackoReleaseCallResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("release"),
    release: GmackoReleaseView,
    canRequest: Schema.Boolean,
    /** A write to this operation was sent and never answered. It must not be sent again. */
    unanswered: Schema.Boolean,
    /** An unanswered write never arrived, by Runway's own clock and record. */
    nothingRequested: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("confirm"), confirmation: GmackoRelayConfirmation }),
  Schema.Struct({
    kind: Schema.Literal("unknown"),
    operationId: Schema.NullOr(operationId),
    callId,
  }),
  Schema.Struct({
    kind: Schema.Literal("call"),
    call: GmackoRelayCallStatus,
    nothingRequested: Schema.Boolean,
  }),
]);
export type GmackoReleaseCallResult = typeof GmackoReleaseCallResult.Type;
