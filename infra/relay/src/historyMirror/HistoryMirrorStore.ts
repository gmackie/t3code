import {
  HistoryMirrorBackfill,
  HistoryMirrorPolicy,
  HistoryMirrorRecordKind,
  HISTORY_BLOB_QUOTA,
  type HistoryMirrorBatch,
  type HistoryMirrorChanges,
  type HistoryMirrorRecord,
  type HistoryMirrorState,
  type HistoryMirrorBlob,
  type HistoryMirrorRead,
} from "@t3tools/contracts/historyMirror";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { verifyHistoryRead } from "@t3tools/shared/historyMirrorDevice";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const BackfillJson = Schema.fromJsonString(HistoryMirrorBackfill);
const encodeBackfill = Schema.encodeSync(BackfillJson);
const decodeBackfill = Schema.decodeSync(BackfillJson);
const PolicyJson = Schema.fromJsonString(HistoryMirrorPolicy);
const decodePolicy = Schema.decodeSync(PolicyJson);
const encodePolicy = Schema.encodeSync(PolicyJson);
const encodeKeys = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const PART_CHARS = 512 * 1024;
const PAGE_RECORDS = 200;
const PAGE_CHARS = 1_048_576;

class MissingArchive extends Schema.TaggedError<MissingArchive>()("MissingArchive", {}) {}

export interface Archive<E, R> {
  readonly get: (key: string) => Effect.Effect<string | null, E, R>;
  readonly put: (key: string, sealed: string) => Effect.Effect<unknown, E, R>;
  readonly remove: (keys: string[]) => Effect.Effect<void, E, R>;
}

export const migrate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS mirror_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      acknowledged_sequence INTEGER NOT NULL,
      backfill_json TEXT,
      last_change INTEGER NOT NULL
    )`;
  yield* sql`INSERT OR IGNORE INTO mirror_state VALUES (1, 0, NULL, 0)`;
  yield* sql`CREATE TABLE IF NOT EXISTS mirror_records (
      kind TEXT NOT NULL, id TEXT NOT NULL, thread_id TEXT NOT NULL, revision INTEGER NOT NULL,
      ordinal REAL, removed INTEGER NOT NULL, chars INTEGER NOT NULL,
      change INTEGER NOT NULL UNIQUE, PRIMARY KEY (kind, id)
    )`;
  yield* sql`CREATE INDEX IF NOT EXISTS mirror_records_thread ON mirror_records (thread_id, change)`;
  yield* sql`CREATE TABLE IF NOT EXISTS mirror_parts (
      kind TEXT NOT NULL, id TEXT NOT NULL, part INTEGER NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (kind, id, part)
    )`;
  yield* sql`CREATE TABLE IF NOT EXISTS mirror_config (
      id INTEGER PRIMARY KEY CHECK (id = 1), policy TEXT, saved_at INTEGER NOT NULL, reset_at INTEGER NOT NULL
    )`;
  yield* sql`INSERT OR IGNORE INTO mirror_config VALUES (1,NULL,0,0)`;
  yield* sql`CREATE TABLE IF NOT EXISTS mirror_metadata (
      kind TEXT NOT NULL, id TEXT NOT NULL, epoch TEXT, run_id TEXT, blob TEXT UNIQUE,
      status TEXT, bytes INTEGER NOT NULL, PRIMARY KEY(kind,id)
    )`;
  yield* sql`CREATE INDEX IF NOT EXISTS mirror_run ON mirror_metadata(run_id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS mirror_output ON mirror_metadata(status)`;
  yield* sql`CREATE INDEX IF NOT EXISTS mirror_epoch ON mirror_metadata(epoch)`;
  yield* sql`CREATE TABLE IF NOT EXISTS mirror_cleanup (blob TEXT PRIMARY KEY)`;
  yield* sql`CREATE TABLE IF NOT EXISTS mirror_archives (
    kind TEXT NOT NULL,id TEXT NOT NULL, archive_key TEXT NOT NULL, bytes INTEGER NOT NULL,
    PRIMARY KEY(kind,id))`;
  yield* sql`CREATE TABLE IF NOT EXISTS mirror_reads (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL)`;
  yield* sql`CREATE INDEX IF NOT EXISTS mirror_expiry ON mirror_reads(expires)`;
});

const config = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    policy: string | null;
    saved_at: number;
    reset_at: number;
    last_change: number;
    backfill_json: string | null;
    acknowledged_sequence: number;
  }>`
    SELECT * FROM mirror_config JOIN mirror_state USING(id)`;
  return { ...row!, access: row!.policy === null ? undefined : decodePolicy(row!.policy) };
});

const usage = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ bytes: number; cleanup: number }>`SELECT
    COALESCE(SUM(bytes),0)+(SELECT COALESCE(SUM(bytes),0) FROM mirror_archives) AS bytes, (SELECT COUNT(*) FROM mirror_cleanup) AS cleanup
    FROM mirror_metadata WHERE status='available'`;
  return row!;
});

export const state = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const row = yield* config;
  const { access } = row;
  const epochs = yield* sql<{
    epoch: string;
  }>`SELECT DISTINCT epoch FROM mirror_metadata WHERE epoch IS NOT NULL`;
  const pending = yield* sql<{
    kind: HistoryMirrorRecord["kind"];
    id: string;
    thread_id: HistoryMirrorRecord["threadId"];
    revision: number;
    epoch: string;
    blob: string;
  }>`
    SELECT kind,id,thread_id,revision,epoch,blob FROM mirror_metadata JOIN mirror_records USING(kind,id)
    WHERE status='pending' LIMIT 24`;
  return {
    acknowledgedSequence: row.acknowledged_sequence,
    backfill: row.backfill_json === null ? null : decodeBackfill(row.backfill_json),
    access: access && {
      owner: access.owner,
      hostKey: access.hostKey,
      epoch: access.epoch,
      devices: access.grants.map((g) => g.device),
      epochs: epochs.map((e) => e.epoch),
    },
    pending: pending.map((p) => ({
      kind: p.kind,
      id: p.id,
      threadId: p.thread_id,
      revision: p.revision,
      epoch: p.epoch,
      blob: { id: p.blob, status: "pending" as const },
    })),
    ...(yield* usage),
  } satisfies HistoryMirrorState;
});

const write = Effect.fnUntraced(function* (record: HistoryMirrorRecord) {
  const sql = yield* SqlClient.SqlClient;
  const [thread] = yield* sql<{ removed: number }>`SELECT removed FROM mirror_records
    WHERE kind='thread' AND id=${record.threadId}`;
  if (record.kind !== "thread" && thread?.removed === 1) return;
  if (record.runId && record.kind !== "run") {
    const [run] = yield* sql<{
      removed: number;
    }>`SELECT removed FROM mirror_records WHERE kind='run' AND id=${record.runId}`;
    if (run?.removed === 1) return;
  }
  const [stored] = yield* sql<{ revision: number; removed: number; epoch: string | null }>`
    SELECT revision,removed,epoch FROM mirror_records LEFT JOIN mirror_metadata USING(kind,id)
    WHERE kind=${record.kind} AND id=${record.id}`;
  if (
    stored &&
    (stored.revision > record.revision ||
      (stored.revision === record.revision &&
        (stored.removed === 1 ||
          (record.sealed !== null && (stored.epoch !== null || !record.epoch)))))
  )
    return;

  const remove = record.sealed === null;
  const affected =
    remove && record.kind === "thread"
      ? sql`thread_id=${record.threadId}`
      : remove && record.kind === "run"
        ? sql`thread_id=${record.threadId} AND (run_id=${record.id} OR (kind='run' AND id=${record.id}))`
        : sql`kind=${record.kind} AND id=${record.id}`;
  const existing = sql`SELECT kind,id FROM mirror_records LEFT JOIN mirror_metadata USING(kind,id) WHERE ${affected}`;
  yield* sql`INSERT OR IGNORE INTO mirror_cleanup SELECT blob FROM mirror_metadata
    WHERE blob IS NOT NULL AND (kind,id) IN (${existing})`;
  yield* sql`INSERT OR IGNORE INTO mirror_cleanup SELECT archive_key FROM mirror_archives WHERE (kind,id) IN (${existing})`;
  yield* sql`DELETE FROM mirror_archives WHERE (kind,id) IN (${existing})`;
  yield* sql`DELETE FROM mirror_parts WHERE (kind,id) IN (${existing})`;
  yield* sql`DELETE FROM mirror_records WHERE (kind,id) IN (${existing})`;
  if ((remove && record.kind === "thread") || (remove && record.kind === "run")) {
    yield* sql`DELETE FROM mirror_metadata WHERE NOT EXISTS
      (SELECT 1 FROM mirror_records r WHERE r.kind=mirror_metadata.kind AND r.id=mirror_metadata.id)`;
  }
  yield* sql`UPDATE mirror_state SET last_change=last_change+1`;
  const sealed = record.sealed ?? "";
  yield* sql`INSERT INTO mirror_records (kind,id,thread_id,revision,ordinal,removed,chars,change)
    SELECT ${record.kind},${record.id},${record.threadId},${record.revision},${record.ordinal},
    ${remove ? 1 : 0},${sealed.length},last_change FROM mirror_state`;
  const blob = remove ? undefined : record.blob;
  yield* sql`INSERT OR REPLACE INTO mirror_metadata VALUES
    (${record.kind},${record.id},${record.epoch ?? null},${record.runId ?? null},${blob?.id ?? null},${blob?.status ?? null},0)`;
  for (let part = 0; part * PART_CHARS < sealed.length; part++) {
    yield* sql`INSERT INTO mirror_parts VALUES (${record.kind},${record.id},${part},${sealed.slice(part * PART_CHARS, (part + 1) * PART_CHARS)})`;
  }
});

const before = (left: HistoryMirrorBackfill, right: HistoryMirrorBackfill) =>
  left.throughSequence < right.throughSequence ||
  (left.throughSequence === right.throughSequence &&
    (left.kind === right.kind
      ? left.afterId < right.afterId
      : HistoryMirrorRecordKind.literals.indexOf(left.kind) <
        HistoryMirrorRecordKind.literals.indexOf(right.kind)));

const erase = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT OR IGNORE INTO mirror_cleanup SELECT blob FROM mirror_metadata WHERE blob IS NOT NULL`;
  yield* sql`INSERT OR IGNORE INTO mirror_cleanup SELECT archive_key FROM mirror_archives`;
  yield* sql`DELETE FROM mirror_archives`;
  yield* sql`DELETE FROM mirror_metadata`;
  yield* sql`DELETE FROM mirror_parts`;
  yield* sql`DELETE FROM mirror_records`;
  yield* sql`DELETE FROM mirror_reads`;
  yield* sql`UPDATE mirror_state SET acknowledged_sequence=0,backfill_json=NULL,last_change=last_change+1`;
  yield* sql`UPDATE mirror_config SET policy=NULL,saved_at=0,reset_at=(SELECT last_change FROM mirror_state)`;
});

export const clear = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(erase);
});

export const publish = Effect.fnUntraced(function* <E = never, R = never>(
  batch: HistoryMirrorBatch,
  archive?: Archive<E, R>,
) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const output = batch.output;
  if (output) {
    const current = yield* config;
    if (!current.access || current.access.epoch !== batch.epoch || !archive) return yield* state;
    const [pending] =
      yield* sql`SELECT 1 FROM mirror_metadata WHERE blob=${output.id} AND status='pending'`;
    if (!pending) return yield* state;
    const bytes = output.sealed?.length ?? 0;
    const quota = output.quota || (yield* usage).bytes + bytes > HISTORY_BLOB_QUOTA;
    if (!quota && output.sealed !== null) yield* archive.put(output.id, output.sealed);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        const [active] =
          yield* sql`SELECT 1 FROM mirror_metadata WHERE blob=${output.id} AND status='pending'`;
        if (!active) {
          yield* sql`INSERT OR IGNORE INTO mirror_cleanup SELECT ${output.id} WHERE NOT EXISTS
          (SELECT 1 FROM mirror_metadata WHERE blob=${output.id})`;
          return;
        }
        yield* sql`UPDATE mirror_metadata SET status=${quota ? "quota" : output.sealed === null ? "missing" : "available"},bytes=${quota ? 0 : bytes} WHERE blob=${output.id}`;
        yield* sql`UPDATE mirror_state SET last_change=last_change+1`;
        yield* sql`UPDATE mirror_records SET change=(SELECT last_change FROM mirror_state)
        WHERE (kind,id) IN (SELECT kind,id FROM mirror_metadata WHERE blob=${output.id})`;
      }),
    );
    return yield* state;
  }
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const current = yield* config;
      if (current.access?.epoch !== batch.epoch) return yield* state;
      if (batch.configure) {
        if (
          current.access &&
          (current.access.owner !== batch.configure.owner ||
            current.access.hostKey !== batch.configure.hostKey)
        )
          yield* erase;
        if (!current.access)
          yield* sql`UPDATE mirror_state SET acknowledged_sequence=0,backfill_json=NULL`;
        yield* sql`UPDATE mirror_config SET policy=${encodePolicy(batch.configure)}`;
        return yield* state;
      }
      if (
        batch.throughSequence < current.acknowledged_sequence ||
        (batch.backfill &&
          ((batch.backfill.throughSequence <= current.acknowledged_sequence &&
            current.acknowledged_sequence !== 0) ||
            (current.backfill_json !== null &&
              before(batch.backfill, decodeBackfill(current.backfill_json)))))
      )
        return yield* state;
      for (const record of batch.records) {
        if (record.epoch !== batch.epoch || record.blob?.status === "available") continue;
        yield* write(record);
      }
      yield* sql`UPDATE mirror_state SET acknowledged_sequence=${batch.throughSequence},
      backfill_json=${batch.backfill === null ? null : encodeBackfill(batch.backfill)}`;
      yield* sql`UPDATE mirror_config SET saved_at=${now}`;
      return yield* state;
    }),
  );
});

// Only the object alarm calls this, serialized with publishers and cleanup. An interrupted
// copy keeps the SQL original and a cleanup receipt until the archive pointer commits.
export const compact = Effect.fnUntraced(function* <E, R>(archive: Archive<E, R>) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ kind: string; id: string; change: number; chars: number }>`
    SELECT r.kind,r.id,r.change,r.chars FROM mirror_records r
    WHERE r.kind IN ('message','turn-item') AND r.removed=0 AND r.chars<=${PAGE_CHARS}
    AND r.change < (SELECT last_change FROM mirror_state)-${PAGE_RECORDS}
    AND NOT EXISTS(SELECT 1 FROM mirror_archives a WHERE a.kind=r.kind AND a.id=r.id)
    ORDER BY r.change LIMIT 8`;
  if (!rows.length) return false;
  let used = (yield* usage).bytes;
  for (const row of rows) {
    if (used + row.chars > HISTORY_BLOB_QUOTA) return false;
    const parts = yield* sql<{
      data: string;
    }>`SELECT data FROM mirror_parts WHERE kind=${row.kind} AND id=${row.id} ORDER BY part`;
    const key = "archive/" + row.change;
    const sealed = parts.map((part) => part.data).join("");
    if (sealed.length !== row.chars) return false;
    yield* sql`INSERT OR IGNORE INTO mirror_cleanup VALUES(${key})`;
    yield* archive.put(key, sealed);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO mirror_archives VALUES(${row.kind},${row.id},${key},${row.chars})`;
        yield* sql`DELETE FROM mirror_parts WHERE kind=${row.kind} AND id=${row.id}`;
        yield* sql`DELETE FROM mirror_cleanup WHERE blob=${key}`;
      }),
    );
    used += row.chars;
  }
  return rows.length === 8;
});

export const changes = Effect.fnUntraced(function* <E = never, R = never>(
  query: {
    readonly after: number;
    readonly before?: number | undefined;
    readonly list?: boolean;
    readonly threadId?: string | undefined;
  },
  archive?: Archive<E, R>,
) {
  const sql = yield* SqlClient.SqlClient;
  const current = yield* config;
  const reset =
    query.after > current.last_change || (query.after > 0 && query.after < current.reset_at);
  const after = reset ? 0 : query.after;
  // A baseline walks toward older rows. Intervening writes, especially tombstones, are read first.
  const backwards =
    reset || query.before === 0 || (query.before !== undefined && after === current.last_change);
  const ceiling = reset || !query.before ? current.last_change + 1 : query.before;
  const rows = yield* sql<{
    kind: HistoryMirrorRecord["kind"];
    id: string;
    thread_id: HistoryMirrorRecord["threadId"];
    revision: number;
    ordinal: number | null;
    removed: number;
    chars: number;
    change: number;
    epoch: string | null;
    blob: string | null;
    status: HistoryMirrorBlob["status"];
    run_id: string | null;
    archive_key: string | null;
  }>`SELECT * FROM mirror_records LEFT JOIN mirror_metadata USING(kind,id) LEFT JOIN mirror_archives USING(kind,id)
    WHERE ${backwards ? sql`change<${ceiling}` : sql`change>${after}`}
      ${query.threadId === undefined ? (query.list ? sql`AND kind='thread'` : sql``) : sql`AND thread_id=${query.threadId}`}
    ORDER BY change ${backwards ? sql`DESC` : sql`ASC`} LIMIT ${PAGE_RECORDS + 1}`;
  const records: Array<HistoryMirrorRecord> = [];
  let archived = 0;
  let chars = 0;
  let cursor = after;
  for (const row of rows) {
    if (records.length === PAGE_RECORDS || (records.length > 0 && chars + row.chars > PAGE_CHARS))
      break;
    if (row.archive_key && ++archived > 16) break;
    const sealed = row.archive_key
      ? archive
        ? yield* archive.get(row.archive_key)
        : null
      : (yield* sql<{
          data: string;
        }>`SELECT data FROM mirror_parts WHERE kind=${row.kind} AND id=${row.id} ORDER BY part`)
          .map((p) => p.data)
          .join("");
    if (sealed === null || sealed.length !== row.chars) return yield* new MissingArchive({});
    records.push({
      kind: row.kind,
      id: row.id,
      threadId: row.thread_id,
      revision: row.revision,
      ordinal: row.ordinal,
      sealed: row.removed === 1 ? null : sealed,
      epoch: row.epoch ?? undefined,
      blob: row.blob ? { id: row.blob, status: row.status } : undefined,
      runId: row.run_id ?? undefined,
    });
    chars += row.chars;
    cursor = row.change;
  }
  const hasMore = records.length < rows.length;
  return {
    records,
    cursor: !backwards && hasMore ? cursor : current.last_change,
    before: backwards ? (hasMore ? cursor : undefined) : query.before,
    hasMore: hasMore || (!backwards && query.before !== undefined),
    reset,
    savedAt: current.saved_at,
    backfilling: current.backfill_json !== null,
  } satisfies HistoryMirrorChanges;
});

export const read = Effect.fnUntraced(function* <E, R>(
  environmentId: EnvironmentId,
  userId: string,
  request: HistoryMirrorRead,
  archive: Archive<E, R>,
) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* Clock.currentTimeMillis;
  const { access } = yield* config;
  const grant = access?.grants.find((g) => g.device === request.device);
  if (
    !access ||
    !grant ||
    access.owner !== userId ||
    Math.abs(now - request.issuedAt) > 60000 ||
    !verifyHistoryRead({ environmentId, owner: userId, hostKey: access.hostKey }, request)
  )
    return null;
  yield* sql`DELETE FROM mirror_reads WHERE expires<${now}`;
  const inserted =
    yield* sql`INSERT OR IGNORE INTO mirror_reads VALUES(${request.nonce},${request.issuedAt + 60000}) RETURNING nonce`;
  if (!inserted.length) return null;
  const auth = { epoch: access.epoch, hostKey: access.hostKey, grant };
  if (request.blob) {
    const available = sql`SELECT 1 FROM mirror_metadata JOIN mirror_records USING(kind,id)
      WHERE blob=${request.blob} AND status='available' AND thread_id=${request.threadId ?? ""}`;
    if (!(yield* available).length)
      return { ...auth, records: [], cursor: request.after, hasMore: false, output: null };
    const output = yield* archive.get(request.blob);
    if ((yield* config).access?.epoch !== access.epoch || !(yield* available).length) return null;
    return { ...auth, records: [], cursor: request.after, hasMore: false, output };
  }
  const page = yield* changes({ ...request, list: true }, archive);
  if ((yield* config).access?.epoch !== access.epoch) return null;
  return { ...auth, ...page, ...(yield* usage) };
});

export const cleanup = Effect.fnUntraced(function* <E, R>(archive: Archive<E, R>) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ blob: string }>`SELECT blob FROM mirror_cleanup LIMIT 128`;
  if (rows.length) {
    const keys = rows.map((r) => r.blob);
    yield* archive.remove(keys);
    yield* sql`DELETE FROM mirror_cleanup WHERE blob IN (SELECT value FROM json_each(${encodeKeys(keys)}))`;
  }
  return rows.length === 128;
});
