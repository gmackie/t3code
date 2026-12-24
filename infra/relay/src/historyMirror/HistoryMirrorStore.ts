import {
  HistoryMirrorBackfill,
  type HistoryMirrorBatch,
  type HistoryMirrorChanges,
  type HistoryMirrorRecord,
  type HistoryMirrorState,
} from "@t3tools/contracts/historyMirror";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const BackfillJson = Schema.fromJsonString(HistoryMirrorBackfill);
const encodeBackfill = Schema.encodeSync(BackfillJson);
const decodeBackfill = Schema.decodeSync(BackfillJson);
// A SQLite row in a Durable Object is limited to 2 MB, and sealed content can be larger.
const PART_CHARS = 512 * 1024;
const PAGE_RECORDS = 200;
const PAGE_CHARS = 1_048_576;

export const migrate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mirror_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      acknowledged_sequence INTEGER NOT NULL,
      backfill_json TEXT,
      last_change INTEGER NOT NULL
    )`;
  yield* sql`INSERT OR IGNORE INTO mirror_state VALUES (1, 0, NULL, 0)`;
  // `change` orders writes here. Host revisions repeat across a backfill, so readers page by it.
  yield* sql`
    CREATE TABLE IF NOT EXISTS mirror_records (
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      ordinal REAL,
      removed INTEGER NOT NULL,
      chars INTEGER NOT NULL,
      change INTEGER NOT NULL UNIQUE,
      PRIMARY KEY (kind, id)
    )`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS mirror_records_thread ON mirror_records (thread_id, change)`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mirror_parts (
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      part INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (kind, id, part)
    )`;
});

export const state = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ acknowledged_sequence: number; backfill_json: string | null }>`
    SELECT acknowledged_sequence, backfill_json FROM mirror_state`;
  return {
    acknowledgedSequence: row!.acknowledged_sequence,
    backfill: row!.backfill_json === null ? null : decodeBackfill(row!.backfill_json),
  } satisfies HistoryMirrorState;
});

const write = Effect.fnUntraced(function* (record: HistoryMirrorRecord) {
  const sql = yield* SqlClient.SqlClient;
  const [thread] = yield* sql<{ revision: number; removed: number }>`
    SELECT revision, removed FROM mirror_records
    WHERE kind = 'thread' AND id = ${record.threadId}`;
  // Nothing is added to a removed thread until the host sends the thread itself again.
  if (record.kind !== "thread" && thread?.removed === 1) return;
  const [stored] = yield* sql<{ revision: number }>`
    SELECT revision FROM mirror_records WHERE kind = ${record.kind} AND id = ${record.id}`;
  if (stored !== undefined && stored.revision > record.revision) return;
  if (record.kind === "thread" && record.sealed === null) {
    yield* sql`
      DELETE FROM mirror_parts WHERE (kind, id) IN (
        SELECT kind, id FROM mirror_records WHERE thread_id = ${record.threadId})`;
    yield* sql`DELETE FROM mirror_records WHERE thread_id = ${record.threadId}`;
  }
  yield* sql`UPDATE mirror_state SET last_change = last_change + 1`;
  const sealed = record.sealed ?? "";
  yield* sql`
    INSERT OR REPLACE INTO mirror_records
      (kind, id, thread_id, revision, ordinal, removed, chars, change)
    SELECT ${record.kind}, ${record.id}, ${record.threadId}, ${record.revision},
      ${record.ordinal}, ${record.sealed === null ? 1 : 0}, ${sealed.length}, last_change
    FROM mirror_state`;
  yield* sql`DELETE FROM mirror_parts WHERE kind = ${record.kind} AND id = ${record.id}`;
  for (let part = 0; part * PART_CHARS < sealed.length; part++) {
    yield* sql`
      INSERT INTO mirror_parts VALUES (${record.kind}, ${record.id}, ${part},
        ${sealed.slice(part * PART_CHARS, (part + 1) * PART_CHARS)})`;
  }
});

/** Stores a batch and the host's progress together. Sending it again changes nothing that matters. */
export const publish = Effect.fnUntraced(function* (batch: HistoryMirrorBatch) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const record of batch.records) yield* write(record);
      yield* sql`
        UPDATE mirror_state SET
          acknowledged_sequence = MAX(acknowledged_sequence, ${batch.throughSequence}),
          backfill_json = ${batch.backfill === null ? null : encodeBackfill(batch.backfill)}`;
      return yield* state;
    }),
  );
});

export const changes = Effect.fnUntraced(function* (query: {
  readonly after: number;
  readonly threadId?: string | undefined;
}) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    kind: HistoryMirrorRecord["kind"];
    id: string;
    thread_id: HistoryMirrorRecord["threadId"];
    revision: number;
    ordinal: number | null;
    removed: number;
    chars: number;
    change: number;
  }>`
    SELECT * FROM mirror_records
    WHERE change > ${query.after}
      ${query.threadId === undefined ? sql`` : sql`AND thread_id = ${query.threadId}`}
    ORDER BY change LIMIT ${PAGE_RECORDS + 1}`;
  const records: Array<HistoryMirrorRecord> = [];
  let chars = 0;
  let cursor = query.after;
  for (const row of rows) {
    if (records.length === PAGE_RECORDS || (records.length > 0 && chars + row.chars > PAGE_CHARS))
      break;
    const parts = yield* sql<{ data: string }>`
      SELECT data FROM mirror_parts WHERE kind = ${row.kind} AND id = ${row.id} ORDER BY part`;
    records.push({
      kind: row.kind,
      id: row.id,
      threadId: row.thread_id,
      revision: row.revision,
      ordinal: row.ordinal,
      sealed: row.removed === 1 ? null : parts.map((part) => part.data).join(""),
    });
    chars += row.chars;
    cursor = row.change;
  }
  return { records, cursor, hasMore: records.length < rows.length } satisfies HistoryMirrorChanges;
});

export const clear = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DELETE FROM mirror_parts`;
      yield* sql`DELETE FROM mirror_records`;
      // The change counter keeps rising so a reader's old cursor still finds the refill.
      yield* sql`UPDATE mirror_state SET acknowledged_sequence = 0, backfill_json = NULL`;
    }),
  );
});
