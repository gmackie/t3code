import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type HistoryMirrorBatch,
  type HistoryMirrorRecord,
  type HistoryMirrorRecordKind,
} from "@t3tools/contracts/historyMirror";
import {
  importHistoryMirrorKey,
  sealHistoryMirrorContent,
} from "@t3tools/shared/historyMirrorCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { EVENT_LOG_PRUNED_THROUGH } from "../persistence/OrchestrationEventStore.ts";

const KEY_SECRET_NAME = "history-mirror-key";
// Bound what one pass holds in memory and how long it keeps a database reader.
const EVENT_PAGE_SIZE = 200;
const BATCH_MAX_RECORDS = 100;
const BATCH_MAX_SEALED_CHARS = 1_048_576;

/** Where batches go. It owns the cursor, so a restarted host resumes from what was stored. */
export class HistoryMirrorSink extends Context.Service<
  HistoryMirrorSink,
  {
    readonly acknowledgedSequence: Effect.Effect<number, HistoryMirrorSinkError>;
    readonly upload: (batch: HistoryMirrorBatch) => Effect.Effect<void, HistoryMirrorSinkError>;
  }
>()("t3/historyMirror/HistoryMirrorPublisher/HistoryMirrorSink") {}

export class HistoryMirrorSinkError extends Schema.TaggedError<HistoryMirrorSinkError>()(
  "HistoryMirrorSinkError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The history mirror did not accept the request.";
  }
}

export class HistoryMirrorPublishError extends Schema.TaggedError<HistoryMirrorPublishError>()(
  "HistoryMirrorPublishError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to publish history to the mirror.";
  }
}

/** Events the mirror has not seen were pruned, so it has to be filled from the rows again. */
export class HistoryMirrorBackfillRequiredError extends Schema.TaggedError<HistoryMirrorBackfillRequiredError>()(
  "HistoryMirrorBackfillRequiredError",
  { acknowledgedSequence: Schema.Int, prunedThrough: Schema.Int },
) {
  override get message(): string {
    return "The history mirror is older than the event log and needs a backfill.";
  }
}

export class HistoryMirrorPublisher extends Context.Service<
  HistoryMirrorPublisher,
  {
    /** Sends every change the mirror does not have yet and returns the sequence it now holds. */
    readonly publishPending: Effect.Effect<
      number,
      HistoryMirrorPublishError | HistoryMirrorBackfillRequiredError
    >;
  }
>()("t3/historyMirror/HistoryMirrorPublisher") {}

const TABLES: Record<HistoryMirrorRecordKind, { readonly table: string; readonly id: string }> = {
  thread: { table: "threads", id: "thread_id" },
  run: { table: "runs", id: "run_id" },
  "run-attempt": { table: "run_attempts", id: "attempt_id" },
  node: { table: "nodes", id: "node_id" },
  subagent: { table: "subagents", id: "subagent_id" },
  "provider-thread": { table: "provider_threads", id: "provider_thread_id" },
  "provider-turn": { table: "provider_turns", id: "provider_turn_id" },
  "runtime-request": { table: "runtime_requests", id: "runtime_request_id" },
  message: { table: "messages", id: "message_id" },
  "turn-item": { table: "turn_items", id: "turn_item_id" },
  plan: { table: "plans", id: "plan_id" },
  "checkpoint-scope": { table: "checkpoint_scopes", id: "scope_id" },
  checkpoint: { table: "checkpoints", id: "checkpoint_id" },
  "context-handoff": { table: "context_handoffs", id: "context_handoff_id" },
  "context-transfer": { table: "context_transfers", id: "context_transfer_id" },
};

const isRecordKind = (value: string): value is HistoryMirrorRecordKind =>
  Object.hasOwn(TABLES, value);

interface Change {
  readonly kind: HistoryMirrorRecordKind;
  readonly id: string;
  readonly threadId: ThreadId;
  readonly revision: number;
}

interface Row {
  readonly id: string;
  readonly content: string;
  readonly ordinal: number | null;
  readonly removed: number;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sink = yield* HistoryMirrorSink;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId: EnvironmentId = yield* serverEnvironment.getEnvironmentId;
  const loadKey = yield* Effect.cached(
    secrets.getOrCreateRandom(KEY_SECRET_NAME, 32).pipe(
      Effect.flatMap((bytes) =>
        Effect.tryPromise({
          try: () => importHistoryMirrorKey(bytes),
          catch: (cause) => new HistoryMirrorPublishError({ cause }),
        }),
      ),
    ),
  );

  // Tool output can be large and is uploaded separately, so it is left out here without
  // decoding the row. Rows the timeline draws inline keep theirs.
  const readRows = (kind: HistoryMirrorRecordKind, ids: ReadonlyArray<string>) => {
    const { table, id } = TABLES[kind];
    const content =
      kind === "turn-item"
        ? sql`CASE
            WHEN type IN ('command_execution', 'dynamic_tool') AND inline_work_output = 0
              AND json_type(payload_json, '$.output') IS NOT NULL
            THEN json_set(json_remove(payload_json, '$.output'), '$.outputOmitted', json('true'))
            ELSE payload_json
          END`
        : sql`payload_json`;
    return sql<Row>`
      SELECT
        ${sql(id)} AS id,
        ${content} AS content,
        json_extract(payload_json, '$.ordinal') AS ordinal,
        ${kind === "thread" ? sql`deleted_at IS NOT NULL` : sql`0`} AS removed
      FROM ${sql(`orchestration_v2_projection_${table}`)}
      WHERE ${sql(id)} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;
  };

  /** The last change of each row in the next page of events, with the rows as they are now. */
  const readPage = (afterSequence: number) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          // Read with the events, so pruning cannot slip between the two.
          const [pruned] = yield* sql<{ through: number }>`
            SELECT last_sequence AS through FROM orchestration_v2_projection_metadata
            WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH}`;
          if (pruned !== undefined && afterSequence < pruned.through) {
            return yield* new HistoryMirrorBackfillRequiredError({
              acknowledgedSequence: afterSequence,
              prunedThrough: pruned.through,
            });
          }
          const events = yield* sql<{
            sequence: number;
            eventType: string;
            threadId: string;
            recordId: string | null;
          }>`
            SELECT
              sequence,
              event_type AS "eventType",
              stream_id AS "threadId",
              CASE
                WHEN event_type LIKE 'thread.%' THEN stream_id
                WHEN event_type LIKE 'run.%' THEN
                  COALESCE(json_extract(payload_json, '$.runId'), json_extract(payload_json, '$.id'))
                ELSE json_extract(payload_json, '$.id')
              END AS "recordId"
            FROM orchestration_events
            WHERE application_event_version = 2 AND aggregate_kind = 'thread'
              AND sequence > ${afterSequence}
            ORDER BY sequence
            LIMIT ${EVENT_PAGE_SIZE}`;
          const changes = new Map<string, Change>();
          for (const event of events) {
            const kind = event.eventType.slice(0, event.eventType.indexOf("."));
            if (!isRecordKind(kind) || event.recordId === null) continue;
            changes.set(`${kind}:${event.recordId}`, {
              kind,
              id: event.recordId,
              threadId: ThreadId.make(event.threadId),
              revision: event.sequence,
            });
          }
          const rows = new Map<string, Row>();
          for (const [kind, ofKind] of Map.groupBy(changes.values(), (change) => change.kind)) {
            for (const row of yield* readRows(
              kind,
              ofKind.map((change) => change.id),
            )) {
              rows.set(`${kind}:${row.id}`, row);
            }
          }
          return { throughSequence: events.at(-1)?.sequence, changes, rows };
        }),
      )
      .pipe(NodeSqliteClient.readOnly);

  const toRecord = Effect.fnUntraced(function* (change: Change, row: Row | undefined) {
    if (row === undefined || row.removed === 1) {
      // Old tool steps are deleted to save host disk, and the mirror keeps them. Only a
      // deleted thread is removed.
      return change.kind === "thread" ? { ...change, ordinal: null, sealed: null } : undefined;
    }
    const key = yield* loadKey;
    const sealed = yield* Effect.tryPromise({
      try: () => sealHistoryMirrorContent(key, environmentId, change, row.content),
      catch: (cause) => new HistoryMirrorPublishError({ cause }),
    });
    return { ...change, ordinal: row.ordinal, sealed };
  });

  const publishPage = Effect.fnUntraced(function* (afterSequence: number) {
    const { throughSequence, changes, rows } = yield* readPage(afterSequence);
    if (throughSequence === undefined) return undefined;
    let records: Array<HistoryMirrorRecord> = [];
    let chars = 0;
    // Only the page's last batch moves the cursor, so a failure part way sends the page again.
    const upload = (through: number) =>
      sink.upload({ version: 1, environmentId, throughSequence: through, records });
    for (const [key, change] of changes) {
      const record = yield* toRecord(change, rows.get(key));
      if (record === undefined) continue;
      const size = record.sealed?.length ?? 0;
      if (
        records.length > 0 &&
        (records.length >= BATCH_MAX_RECORDS || chars + size > BATCH_MAX_SEALED_CHARS)
      ) {
        yield* upload(afterSequence);
        records = [];
        chars = 0;
      }
      records.push(record);
      chars += size;
    }
    yield* upload(throughSequence);
    return throughSequence;
  });

  const publishPending = Effect.gen(function* () {
    let cursor = yield* sink.acknowledgedSequence;
    for (;;) {
      const next = yield* publishPage(cursor);
      if (next === undefined) return cursor;
      cursor = next;
      yield* Effect.yieldNow;
    }
  }).pipe(
    Effect.mapError((cause) =>
      cause._tag === "HistoryMirrorBackfillRequiredError"
        ? cause
        : new HistoryMirrorPublishError({ cause }),
    ),
    Effect.withSpan("HistoryMirrorPublisher.publishPending"),
  );

  return HistoryMirrorPublisher.of({ publishPending });
});

export const layer = Layer.effect(HistoryMirrorPublisher, make);
