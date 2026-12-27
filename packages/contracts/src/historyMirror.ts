import * as Schema from "effect/Schema";

import { EnvironmentId, NonNegativeInt, ThreadId } from "./baseSchemas.ts";

export const HistoryMirrorRecordKind = Schema.Literals([
  "thread",
  "run",
  "run-attempt",
  "node",
  "subagent",
  "provider-thread",
  "provider-turn",
  "runtime-request",
  "message",
  "turn-item",
  "plan",
  "checkpoint-scope",
  "checkpoint",
  "context-handoff",
  "context-transfer",
]);
export type HistoryMirrorRecordKind = typeof HistoryMirrorRecordKind.Type;

export const HISTORY_BLOB_MAX_CHARS = 8 * 1024 * 1024;
export const HISTORY_BLOB_QUOTA = 512 * 1024 * 1024;
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const Device = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}\.[0-9a-f]{64}$/));
const Epoch = Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/));

export const HistoryMirrorGrant = Schema.Struct({
  device: Device,
  sealed: Schema.NonEmptyString.check(Schema.isMaxLength(32000)),
});
export const HistoryMirrorPolicy = Schema.Struct({
  owner: Schema.NonEmptyString,
  hostKey: Schema.NonEmptyString,
  epoch: Epoch,
  grants: Schema.Array(HistoryMirrorGrant).check(Schema.isMaxLength(32)),
});
export type HistoryMirrorPolicy = typeof HistoryMirrorPolicy.Type;

export const HistoryMirrorBlob = Schema.Struct({
  id: Digest,
  status: Schema.Literals(["pending", "available", "missing", "quota"]),
});
export type HistoryMirrorBlob = typeof HistoryMirrorBlob.Type;

/**
 * One row of a thread as the mirror stores it. Only newer versions replace existing content. Tombstones
 * also win a tie. A removed `thread` record removes everything in that thread.
 */
export const HistoryMirrorRecord = Schema.Struct({
  kind: HistoryMirrorRecordKind,
  id: Schema.String,
  threadId: ThreadId,
  /** Host event sequence of the change. */
  revision: NonNegativeInt,
  ordinal: Schema.NullOr(Schema.Number),
  epoch: Schema.optional(Epoch),
  blob: Schema.optional(HistoryMirrorBlob),
  runId: Schema.optional(Schema.String),
  /** The row's JSON, encrypted with the environment's mirror key. Null when removed. */
  sealed: Schema.NullOr(Schema.String),
});
export type HistoryMirrorRecord = typeof HistoryMirrorRecord.Type;

/** How far a host has got filling the mirror from its rows. The mirror stores it for the host. */
export const HistoryMirrorBackfill = Schema.Struct({
  /** Events after this sequence are published once the backfill ends. */
  throughSequence: NonNegativeInt,
  kind: HistoryMirrorRecordKind,
  /** The last record id of `kind` already sent. */
  afterId: Schema.String,
});
export type HistoryMirrorBackfill = typeof HistoryMirrorBackfill.Type;

export const HistoryMirrorPending = Schema.Struct({
  kind: HistoryMirrorRecordKind,
  id: Schema.String,
  threadId: ThreadId,
  revision: NonNegativeInt,
  epoch: Schema.optional(Epoch),
  blob: HistoryMirrorBlob,
});
export type HistoryMirrorPending = typeof HistoryMirrorPending.Type;

export const HistoryMirrorState = Schema.Struct({
  acknowledgedSequence: NonNegativeInt,
  access: Schema.optional(
    Schema.Struct({
      owner: Schema.String,
      hostKey: Schema.String,
      epoch: Epoch,
      devices: Schema.Array(Device),
      epochs: Schema.Array(Epoch),
    }),
  ),
  pending: Schema.optional(Schema.Array(HistoryMirrorPending)),
  bytes: Schema.optional(NonNegativeInt),
  cleanup: Schema.optional(NonNegativeInt),
  backfill: Schema.NullOr(HistoryMirrorBackfill),
});
export type HistoryMirrorState = typeof HistoryMirrorState.Type;

export const HistoryMirrorBatch = Schema.Struct({
  version: Schema.Literal(1),
  epoch: Schema.optional(Epoch),
  configure: Schema.optional(HistoryMirrorPolicy),
  output: Schema.optional(
    Schema.Struct({
      id: Digest,
      sealed: Schema.NullOr(
        Schema.NonEmptyString.check(Schema.isMaxLength(HISTORY_BLOB_MAX_CHARS)),
      ),
      quota: Schema.optional(Schema.Boolean),
    }),
  ),
  environmentId: EnvironmentId,
  /** The host has sent every change up to this event sequence once this batch is stored. */
  throughSequence: NonNegativeInt,
  backfill: Schema.NullOr(HistoryMirrorBackfill),
  records: Schema.Array(HistoryMirrorRecord).check(Schema.isMaxLength(500)),
});
export type HistoryMirrorBatch = typeof HistoryMirrorBatch.Type;

export const HistoryMirrorRead = Schema.Struct({
  device: Device,
  proof: Schema.String.check(Schema.isPattern(/^[0-9a-f]{128}$/)),
  nonce: Digest,
  issuedAt: NonNegativeInt,
  after: NonNegativeInt,
  before: Schema.optional(NonNegativeInt),
  threadId: Schema.optional(ThreadId),
  blob: Schema.optional(Digest),
});
export type HistoryMirrorRead = typeof HistoryMirrorRead.Type;

export const HistoryMirrorChanges = Schema.Struct({
  records: Schema.Array(HistoryMirrorRecord),
  /** Pass as `after` to read what changed since. */
  cursor: NonNegativeInt,
  before: Schema.optional(NonNegativeInt),
  hasMore: Schema.Boolean,
  grant: Schema.optional(HistoryMirrorGrant),
  epoch: Schema.optional(Epoch),
  hostKey: Schema.optional(Schema.String),
  savedAt: Schema.optional(NonNegativeInt),
  backfilling: Schema.optional(Schema.Boolean),
  reset: Schema.optional(Schema.Boolean),
  bytes: Schema.optional(NonNegativeInt),
  cleanup: Schema.optional(NonNegativeInt),
  output: Schema.optional(Schema.NullOr(Schema.String)),
});
export type HistoryMirrorChanges = typeof HistoryMirrorChanges.Type;
