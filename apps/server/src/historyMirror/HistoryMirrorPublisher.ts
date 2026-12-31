import { CHECKPOINT_DIFF_TRUNCATED_MARKER } from "@t3tools/contracts/checkpointDiff";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type HistoryMirrorBackfill,
  type HistoryMirrorBatch,
  type HistoryMirrorRecord,
  type HistoryMirrorBlob,
  HistoryMirrorRecordKind,
  type HistoryMirrorState,
} from "@t3tools/contracts/historyMirror";
import {
  importHistoryMirrorKey,
  sealHistoryMirrorContent,
} from "@t3tools/shared/historyMirrorCrypto";
import {
  historyBlobId,
  historyKey,
  historyPolicy,
  type HistoryAudience,
} from "@t3tools/shared/historyMirrorDevice";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { CheckpointDiffQuery } from "../checkpointing/CheckpointDiffQuery.ts";
import * as ServerConfig from "../config.ts";
import { capture, preview } from "./HistoryMirrorOutput.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { EVENT_LOG_PRUNED_THROUGH } from "../persistence/OrchestrationEventStore.ts";

const KEY_SECRET_NAME = "history-mirror-key";
// Bound what one pass holds in memory and how long it keeps a database reader.
const EVENT_PAGE_SIZE = 200;
const BACKFILL_PAGE_SIZE = 100;
const BATCH_MAX_RECORDS = 100;
const BATCH_MAX_SEALED_CHARS = 1_048_576;

/** Where batches go. It owns the cursor, so a restarted host resumes from what was stored. */
export class HistoryMirrorSink extends Context.Service<
  HistoryMirrorSink,
  {
    readonly audience: Effect.Effect<
      HistoryAudience & { readonly devices: readonly string[] },
      HistoryMirrorSinkError
    >;
    readonly state: Effect.Effect<HistoryMirrorState, HistoryMirrorSinkError>;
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

export class HistoryMirrorPublisher extends Context.Service<
  HistoryMirrorPublisher,
  {
    /** Sends every change the mirror does not have yet and returns the sequence it now holds. */
    readonly publishPending: Effect.Effect<number, HistoryMirrorPublishError>;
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
  readonly threadId: string;
  readonly content: string;
  readonly ordinal: number | null;
  readonly removed: number;
  readonly inline: number;
  readonly hasOutput: number;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sink = yield* HistoryMirrorSink;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId: EnvironmentId = yield* serverEnvironment.getEnvironmentId;
  const fs = yield* FileSystem.FileSystem;
  const diffs = yield* Effect.serviceOption(CheckpointDiffQuery);
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const loadRoot = yield* Effect.cached(secrets.getOrCreateRandom(KEY_SECRET_NAME, 32));
  const importKey = (bytes: Uint8Array) =>
    Effect.tryPromise({
      try: () => importHistoryMirrorKey(bytes),
      catch: (cause) => new HistoryMirrorPublishError({ cause }),
    });

  // Tool output can be large and is uploaded separately, so it is left out here without
  // decoding the row. Rows the timeline draws inline keep theirs.
  const selectRows = (kind: HistoryMirrorRecordKind) => {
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
    return sql`
      SELECT
        ${sql(id)} AS id,
        ${sql(kind === "context-transfer" ? "target_thread_id" : "thread_id")} AS "threadId",
        ${content} AS content,
        ${kind === "turn-item" ? sql`inline_work_output` : sql`0`} AS inline,
        ${
          kind === "turn-item"
            ? sql`type IN ('command_execution','dynamic_tool') AND inline_work_output = 0
          AND json_type(payload_json, '$.output') IS NOT NULL`
            : sql`0`
        } AS hasOutput,
        json_extract(payload_json, '$.ordinal') AS ordinal,
        ${kind === "thread" ? sql`deleted_at IS NOT NULL` : sql`0`} AS removed
      FROM ${sql(`orchestration_v2_projection_${table}`)}`;
  };

  const readRows = (kind: HistoryMirrorRecordKind, ids: ReadonlyArray<string>) =>
    sql<Row>`${selectRows(kind)}
      WHERE ${sql(TABLES[kind].id)} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;

  const readPrunedThrough = sql<{ through: number }>`
    SELECT last_sequence AS through FROM orchestration_v2_projection_metadata
    WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH}`.pipe(
    Effect.map((rows) => rows[0]?.through ?? 0),
  );

  /** The last change of each row in the next page of events, with the rows as they are now. */
  const readPage = (afterSequence: number) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          // Read with the events, so pruning cannot slip between the two.
          if (afterSequence < (yield* readPrunedThrough)) return undefined;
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

  const fullOutput = Effect.fnUntraced(function* (change: Change) {
    const { id, table } = TABLES[change.kind];
    const [row] = yield* sql<{ content: string; inline: number; thread: string }>`
      SELECT payload_json AS content,${change.kind === "turn-item" ? sql`inline_work_output` : sql`0`} AS inline,
        ${sql(change.kind === "context-transfer" ? "target_thread_id" : "thread_id")} AS thread
        FROM ${sql("orchestration_v2_projection_" + table)} WHERE ${sql(id)}=${change.id}`.pipe(
      NodeSqliteClient.readOnly,
    );
    if (!row || row.thread !== change.threadId) return "missing" as const;
    const source = preview(change.kind, row.content, row.inline !== 0);
    if (!source.hasBlob) return "missing" as const;
    if (source.turn !== undefined && source.output) {
      if (Option.isNone(diffs)) return "missing" as const;
      const saved = yield* diffs.value
        .getTurnDiff({
          threadId: change.threadId,
          fromTurnCount: source.turn - 1,
          toTurnCount: source.turn,
          ignoreWhitespace: false,
        })
        .pipe(Effect.option);
      if (Option.isNone(saved)) return "missing" as const;
      const { diff, repositories } = saved.value;
      source.output.diff = repositories?.length ? { diff, repositories } : diff;
      source.output.truncated = [diff, ...(repositories ?? []).map((r) => r.diff)].some((text) =>
        text.endsWith(CHECKPOINT_DIFF_TRUNCATED_MARKER),
      );
    }
    return yield* capture(fs, attachmentsDir, source);
  });

  const publishPending = Effect.gen(function* () {
    const audience = yield* sink.audience;
    const root = yield* loadRoot;
    let state = yield* sink.state;
    const current = state.access;
    const sameOwner = current?.owner === audience.owner && current.hostKey === audience.hostKey;
    if (!sameOwner || current.devices.join(",") !== audience.devices.join(",")) {
      const configure = yield* Effect.try({
        try: () => historyPolicy(root, audience, audience.devices, sameOwner ? current.epochs : []),
        catch: () => new HistoryMirrorPublishError({ cause: "Invalid device approval." }),
      });
      yield* sink.upload({
        version: 1,
        environmentId,
        throughSequence: state.acknowledgedSequence,
        backfill: state.backfill,
        epoch: current?.epoch,
        configure,
        records: [],
      });
      state = yield* sink.state;
      if (state.access?.epoch !== configure.epoch)
        return yield* new HistoryMirrorPublishError({ cause: "Reader grant changed." });
    }
    if (!state.access || audience.devices.length === 0) return state.acknowledgedSequence;
    const epoch = state.access.epoch;
    const raw = historyKey(root, audience, epoch);
    const key = yield* importKey(raw);

    const toRecord = Effect.fnUntraced(function* (change: Change, row: Row | undefined) {
      if (row === undefined || row.removed === 1) {
        // Host housekeeping can prune individual rows. Only an intentional deletion or rollback removes them.
        return change.kind === "thread"
          ? { ...change, epoch, ordinal: null, sealed: null }
          : undefined;
      }
      const lite = preview(change.kind, row.content, row.inline !== 0);
      if (lite.rolledBack) return { ...change, epoch, ordinal: row.ordinal, sealed: null };
      let blob: HistoryMirrorBlob | undefined;
      if (row.hasOutput === 1 || lite.hasBlob) {
        const captured = yield* fullOutput(change);
        blob = {
          id: historyBlobId(
            raw,
            change,
            typeof captured === "string" ? captured : captured.content,
          ),
          status: typeof captured === "string" ? captured : "pending",
        };
      }
      const sealed = yield* Effect.tryPromise({
        try: () => sealHistoryMirrorContent(key, environmentId, change, lite.content),
        catch: (cause) => new HistoryMirrorPublishError({ cause }),
      });
      return { ...change, epoch, runId: lite.runId, blob, ordinal: row.ordinal, sealed };
    });

    /** Sends records in bounded batches. `batchState` says what the mirror holds after each. */
    const uploadRecords = Effect.fnUntraced(function* (
      records: ReadonlyArray<HistoryMirrorRecord>,
      batchState: (batch: ReadonlyArray<HistoryMirrorRecord>, last: boolean) => HistoryMirrorState,
    ) {
      let start = 0;
      do {
        let end = start;
        let chars = 0;
        while (end < records.length && end - start < BATCH_MAX_RECORDS) {
          chars += records[end]!.sealed?.length ?? 0;
          if (end > start && chars > BATCH_MAX_SEALED_CHARS) break;
          end += 1;
        }
        const batch = records.slice(start, end);
        const { acknowledgedSequence, backfill } = batchState(batch, end === records.length);
        yield* sink.upload({
          version: 1,
          epoch,
          environmentId,
          throughSequence: acknowledgedSequence,
          backfill,
          records: batch,
        });
        start = end;
      } while (start < records.length);
    });

    /** Publishes the next page of events, or returns why there is none to publish. */
    const publishPage = Effect.fnUntraced(function* (afterSequence: number) {
      const page = yield* readPage(afterSequence);
      if (page === undefined) return "pruned" as const;
      const { throughSequence, changes, rows } = page;
      if (throughSequence === undefined) return "caught-up" as const;
      const records: Array<HistoryMirrorRecord> = [];
      for (const [key, change] of changes) {
        const record = yield* toRecord(change, rows.get(key));
        if (record !== undefined) records.push(record);
      }
      // Only the page's last batch moves the cursor, so a failure part way sends the page again.
      yield* uploadRecords(records, (_batch, last) => ({
        acknowledgedSequence: last ? throughSequence : afterSequence,
        backfill: null,
      }));
      return throughSequence;
    });

    /**
     * Sends every row, a page at a time, for what the event log no longer covers. Events after
     * the starting sequence are published afterwards, so changes made meanwhile are not lost.
     */
    const backfill = Effect.fnUntraced(function* (
      acknowledgedSequence: number,
      resume: HistoryMirrorBackfill | null,
    ) {
      const throughSequence =
        resume?.throughSequence ??
        (yield* sql<{ sequence: number }>`
        SELECT COALESCE(MAX(sequence), 0) AS sequence FROM orchestration_events`)[0]!.sequence;
      const kinds = HistoryMirrorRecordKind.literals;
      for (
        let index = resume === null ? 0 : kinds.indexOf(resume.kind);
        index < kinds.length;
        index++
      ) {
        const kind = kinds[index]!;
        const { id } = TABLES[kind];
        // Rows of a deleted thread wait for cleanup on the host; the mirror must not get them back.
        const live =
          kind === "thread"
            ? sql``
            : sql`AND ${sql(kind === "context-transfer" ? "target_thread_id" : "thread_id")} NOT IN (
              SELECT thread_id FROM orchestration_v2_projection_threads
              WHERE deleted_at IS NOT NULL)`;
        let afterId = resume?.kind === kind ? resume.afterId : "";
        for (;;) {
          const rows = yield* sql<Row>`${selectRows(kind)}
          WHERE ${sql(id)} > ${afterId} ${live}
          ORDER BY ${sql(id)} LIMIT ${BACKFILL_PAGE_SIZE}`.pipe(NodeSqliteClient.readOnly);
          if (rows.length === 0) break;
          const records: Array<HistoryMirrorRecord> = [];
          for (const row of rows) {
            const change = {
              kind,
              id: row.id,
              threadId: ThreadId.make(row.threadId),
              revision: throughSequence,
            };
            const record = yield* toRecord(change, row);
            if (record !== undefined) records.push(record);
          }
          yield* uploadRecords(records, (batch) => ({
            acknowledgedSequence,
            backfill: { throughSequence, kind, afterId: batch.at(-1)!.id },
          }));
          afterId = rows.at(-1)!.id;
          yield* Effect.yieldNow;
        }
      }
      yield* uploadRecords([], () => ({
        acknowledgedSequence: throughSequence,
        backfill: null,
      }));
      return throughSequence;
    });

    let cursor = state.acknowledgedSequence;
    // A new mirror needs the rows too: the log never held everything.
    if (state.backfill !== null || cursor === 0) {
      cursor = yield* backfill(cursor, state.backfill);
    }
    for (;;) {
      const next = yield* publishPage(cursor);
      if (next === "caught-up") break;
      cursor = next === "pruned" ? yield* backfill(cursor, null) : next;
      yield* Effect.yieldNow;
    }
    // The relay owns this queue so a host restart between metadata and output cannot lose a job.
    for (;;) {
      const latest = yield* sink.state;
      if (latest.access?.epoch !== epoch || !latest.pending?.length) break;
      for (const job of latest.pending) {
        const bytes = historyKey(root, audience, job.epoch ?? epoch);
        const captured = yield* fullOutput(job);
        const usable =
          typeof captured !== "string" &&
          historyBlobId(bytes, job, captured.content) === job.blob.id;
        const jobKey = yield* importKey(bytes);
        const sealed = usable
          ? yield* Effect.tryPromise({
              try: () =>
                sealHistoryMirrorContent(jobKey, environmentId, job, captured.content, true),
              catch: (cause) => new HistoryMirrorPublishError({ cause }),
            })
          : null;
        yield* sink.upload({
          version: 1,
          environmentId,
          epoch,
          throughSequence: cursor,
          backfill: null,
          records: [],
          output: { id: job.blob.id, sealed, quota: captured === "quota" },
        });
        yield* Effect.yieldNow;
      }
    }
    return cursor;
  }).pipe(
    Effect.mapError((cause) => new HistoryMirrorPublishError({ cause })),
    Effect.withSpan("HistoryMirrorPublisher.publishPending"),
  );

  return HistoryMirrorPublisher.of({ publishPending });
});

export const layer = Layer.effect(HistoryMirrorPublisher, make);
