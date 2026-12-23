import * as Schema from "effect/Schema";

import { NonNegativeInt } from "./baseSchemas.ts";

const merge = /^[0-9a-f]{40}$/;
const operation = /^operation:relay-[0-9a-f]{64}:(upload|promote|rollback):1$/;
const digest = /^sha256:[0-9a-f]{64}$/;
const retained = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const mergeSha = Schema.String.check(Schema.isPattern(merge));
const operationId = Schema.String.check(Schema.isPattern(operation));
const planDigest = Schema.String.check(Schema.isPattern(digest));
const retainedId = Schema.String.check(Schema.isPattern(retained));
const stage = Schema.Literal("staging");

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
]);
export type GmackoReleaseInput = typeof GmackoReleaseInput.Type;

const field = (pattern: RegExp) => ({ type: "string", pattern: pattern.source });
export const gmackoReleaseTools = {
  relay_release_plan: {
    effect: "read",
    properties: { mergeSha: field(merge), stage: { type: "string", const: "staging" } },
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
}).check(
  Schema.makeFilter(
    (view) =>
      view.operationId.endsWith(`:${view.leg}:1`) &&
      (view.reviewRequestId === undefined || view.decision === "pending"),
  ),
);
export type GmackoReleaseView = typeof GmackoReleaseView.Type;

export const GmackoReleaseUnknown = Schema.Struct({
  operationId,
  outcome: Schema.Literal("unknown"),
});

export const GmackoReleaseResult = Schema.Struct({
  release: Schema.Union([GmackoReleaseView, GmackoReleaseUnknown]),
  canRequest: Schema.Boolean,
});
export type GmackoReleaseResult = typeof GmackoReleaseResult.Type;
