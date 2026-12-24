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

/**
 * One row of a thread as the mirror stores it. A mirror replaces a stored record when the
 * revision is the same or higher. A removed `thread` record removes everything in that thread.
 */
export const HistoryMirrorRecord = Schema.Struct({
  kind: HistoryMirrorRecordKind,
  id: Schema.String,
  threadId: ThreadId,
  /** Host event sequence of the change. */
  revision: NonNegativeInt,
  ordinal: Schema.NullOr(Schema.Number),
  /** The row's JSON, encrypted with the environment's mirror key. Null when removed. */
  sealed: Schema.NullOr(Schema.String),
});
export type HistoryMirrorRecord = typeof HistoryMirrorRecord.Type;

export const HistoryMirrorBatch = Schema.Struct({
  version: Schema.Literal(1),
  environmentId: EnvironmentId,
  /** The host has sent every change up to this event sequence once this batch is stored. */
  throughSequence: NonNegativeInt,
  records: Schema.Array(HistoryMirrorRecord),
});
export type HistoryMirrorBatch = typeof HistoryMirrorBatch.Type;
