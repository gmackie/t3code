import { msg } from "gt-i18n";
import type {
  HistoryMirrorChanges,
  HistoryMirrorRecord,
  HistoryMirrorRead,
} from "@t3tools/contracts/historyMirror";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  approvalPrefix,
  historyDevice,
  historyRead,
  historyBlobId,
  openHistoryGrant,
  readHistoryContent,
  type HistoryAudience,
} from "@t3tools/shared/historyMirrorDevice";
import * as DateTime from "effect/DateTime";
import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const HISTORY_SEED = "t3code.cloud.history-reader-v1";
export async function secureHistorySeed(storage: {
  get: () => Promise<string | null | undefined>;
  set: (value: string) => Promise<void>;
  random: () => Uint8Array;
}) {
  const stored = await storage.get();
  if (stored) return Result.getOrThrow(Base64.decode(stored));
  const seed = storage.random();
  await storage.set(Base64.encode(seed));
  return seed;
}

export type SavedRow = {
  readonly key: string;
  readonly record: HistoryMirrorRecord;
  readonly text: string;
  readonly expanded?: string | undefined;
  readonly truncated: boolean;
  readonly projectId?: string | undefined;
  readonly messageKey?: string | undefined;
};
export interface HistoryView {
  readonly status:
    | "closed"
    | "loading"
    | "available"
    | "stale"
    | "backfilling"
    | "never"
    | "denied"
    | "unavailable"
    | "link-error"
    | "missing";
  readonly threadId?: ThreadId | undefined;
  readonly device?: string;
  readonly rows: readonly SavedRow[];
  readonly savedAt?: number | undefined;
  readonly bytes?: number | undefined;
  readonly hasMore?: boolean;
}
const closed: HistoryView = { status: "closed", rows: [] };
const parse = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const show = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value, null, 2);
const rowId = (row: Pick<HistoryMirrorRecord, "threadId" | "kind" | "id">) =>
  JSON.stringify([row.threadId, row.kind, row.id]);

function decodeRow(
  key: Uint8Array,
  audience: HistoryAudience,
  record: HistoryMirrorRecord,
): SavedRow {
  const content = readHistoryContent(key, audience.environmentId, record, record.sealed!);
  const row = parse(content);
  const label = show(
    row.text ??
      row.markdown ??
      row.title ??
      row.command ??
      row.toolName ??
      row.name ??
      (row.type === "command_execution" ? row.input : undefined) ??
      row.status ??
      row.type ??
      row.id ??
      record.id,
  );
  return {
    key: rowId(record),
    record,
    text:
      record.kind === "turn-item" && row.output !== undefined
        ? label + "\n" + show(row.output)
        : label,
    messageKey:
      record.kind === "turn-item" &&
      (row.type === "user_message" || row.type === "assistant_message") &&
      typeof row.messageId === "string"
        ? rowId({ threadId: record.threadId, kind: "message", id: row.messageId })
        : undefined,
    truncated: row.truncated === true || row.outputTruncated === true,
    projectId: typeof row.projectId === "string" ? row.projectId : undefined,
  };
}

// The publisher sends messages and their timeline items independently, sometimes on
// different pages. Keep both in the cache so output expansion still uses its sealed row.
function visibleRows(records: ReadonlyMap<string, SavedRow>, threadId?: ThreadId) {
  const all = Array.from(records.values());
  if (!threadId) return all.filter((row) => row.record.kind === "thread");
  const items = new Map<string, SavedRow>();
  for (const row of all) {
    if (!row.messageKey) continue;
    const current = items.get(row.messageKey);
    if (!current || (row.record.ordinal ?? 0) < (current.record.ordinal ?? 0)) {
      items.set(row.messageKey, row);
    }
  }
  const rows = all.filter((row) => {
    const { record, messageKey } = row;
    if (record.kind === "message") return !items.has(row.key);
    if (messageKey) return items.get(messageKey) === row;
    return record.kind === "turn-item" || record.kind === "run" || record.kind === "checkpoint";
  });
  return rows
    .sort((a, b) => (a.record.ordinal ?? 0) - (b.record.ordinal ?? 0))
    .map((item) => {
      if (!item.messageKey) return item;
      const message = records.get(item.messageKey);
      if (!message || item.expanded !== undefined) return item;
      if (message.expanded !== undefined || message.record.blob?.status === "available")
        return message;
      if (item.record.blob) return item;
      if (message.record.blob || message.record.revision >= item.record.revision) return message;
      return item.text ? item : message;
    });
}

export type HistoryTransport = (payload: HistoryMirrorRead) => Promise<HistoryMirrorChanges | null>;

// A reader is scoped to one sign-in, host key and filter. Nothing leaves this in-memory cache on disk.
export function createHistoryReader(input: {
  audience: HistoryAudience;
  loadSeed: () => Promise<Uint8Array>;
  random: () => Uint8Array;
  send: HistoryTransport;
  now: () => number;
}) {
  const { audience } = input;
  const listeners = new Set<() => void>();
  let view: HistoryView = closed;
  let snapshotView: HistoryView = closed;
  let version = 0;
  let cache = {
    after: 0,
    before: 0 as number | undefined,
    records: new Map<string, SavedRow>(),
    threadId: undefined as ThreadId | undefined,
    epoch: "",
  };
  const commit = (next: HistoryView) => {
    view = next;
    for (const listener of listeners) listener();
  };
  const invalidate = () => {
    cache = { after: 0, before: 0, records: new Map(), threadId: undefined, epoch: "" };
    snapshotView = closed;
    version++;
  };
  const close = () => {
    invalidate();
    commit(closed);
  };
  const load = async (threadId?: ThreadId, expand?: SavedRow, projectId?: string) => {
    if (threadId !== cache.threadId) invalidate();
    const operation = ++version;
    const snapshot = cache;
    commit({ ...closed, threadId, status: "loading" });
    try {
      const seed = await input.loadSeed();
      if (operation !== version) return;
      const request = historyRead(
        seed,
        audience,
        { threadId, after: snapshot.after, before: snapshot.before, blob: expand?.record.blob?.id },
        input.random(),
        input.now(),
      );
      const page = await input.send(request);
      if (operation !== version) return;
      if (!page?.grant || page.hostKey !== audience.hostKey || !page.epoch) {
        invalidate();
        commit({
          status: "denied",
          rows: [],
          device: approvalPrefix(audience) + historyDevice(seed, audience).device,
        });
        return;
      }
      const keys = openHistoryGrant(seed, audience, page.grant, page.epoch);
      const keyFor = (row: HistoryMirrorRecord) => {
        const key = keys.get(row.epoch ?? "");
        if (!key) throw new Error("Missing history key.");
        return key;
      };
      if (expand) {
        if (
          !page.output ||
          page.epoch !== snapshot.epoch ||
          snapshot.records.get(expand.key) !== expand
        ) {
          invalidate();
          commit({ status: "missing", threadId, rows: [] });
          return;
        }
        const key = keyFor(expand.record);
        const content = readHistoryContent(
          key,
          audience.environmentId,
          expand.record,
          page.output,
          true,
        );
        if (historyBlobId(key, expand.record, content) !== expand.record.blob?.id)
          throw new Error("History output mismatch.");
        const data = parse(content);
        const expanded = show(data.attachments ? data : (data.output ?? data.diff ?? data));
        const records = new Map(snapshot.records);
        records.set(expand.key, {
          ...expand,
          expanded,
          truncated: expand.truncated || data.truncated === true,
        });
        cache = { ...snapshot, records };
        commit({
          ...snapshotView,
          rows: snapshotView.rows.map((row) => records.get(row.key) ?? row),
        });
        return;
      }
      if (!page.reset && page.cursor < snapshot.after)
        throw new Error("History cursor moved backwards.");
      const records = page.reset ? new Map<string, SavedRow>() : new Map(snapshot.records);
      for (const row of page.records) {
        if (threadId && row.threadId !== threadId) throw new Error("History thread mismatch.");
        const key = rowId(row);
        const current = records.get(key);
        if (current && current.record.revision > row.revision) continue;
        if (!row.sealed) {
          records.delete(key);
          if (row.kind === "thread" || row.kind === "run") {
            for (const [id, child] of records) {
              if (
                child.record.threadId === row.threadId &&
                (row.kind === "thread" || child.record.runId === row.id)
              )
                records.delete(id);
            }
          }
        } else if (row.epoch) {
          records.set(key, decodeRow(keyFor(row), audience, row));
        }
      }
      if (
        projectId &&
        !Array.from(records.values()).some(
          ({ record, projectId: id }) => record.kind === "thread" && id === projectId,
        )
      ) {
        throw new Error("History project mismatch.");
      }
      const status = page.backfilling
        ? "backfilling"
        : !page.savedAt
          ? "never"
          : input.now() - page.savedAt > 300000
            ? "stale"
            : "available";
      cache = { after: page.cursor, before: page.before, records, threadId, epoch: page.epoch };
      snapshotView = {
        status,
        threadId,
        savedAt: page.savedAt,
        bytes: page.bytes,
        hasMore: page.hasMore,
        rows: visibleRows(records, threadId),
      };
      commit(snapshotView);
    } catch {
      if (operation !== version) return;
      invalidate();
      commit({ status: "unavailable", rows: [], threadId });
    }
  };
  const openLink = async (read: () => Promise<string | undefined>) => {
    const operation = version;
    try {
      const link = await read();
      if (link === undefined || version !== operation) return;
      const match = /^t3-thread:\/\/v2\/([^/?#\s]+)\/([^/?#\s]+)$/.exec(link.trim());
      if (match && decodeURIComponent(match[1]!) === audience.environmentId) {
        return await load(ThreadId.make(decodeURIComponent(match[2]!)));
      }
    } catch {
      if (version !== operation) return;
    }
    invalidate();
    commit({ status: "link-error", rows: [] });
  };
  return {
    load,
    openLink,
    close,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => view,
  };
}

const statuses = {
  "link-error": msg("Paste a thread link for this server."),
  closed: msg("Saved history"),
  loading: msg("Loading…"),
  available: msg("Saved history · read only"),
  stale: msg("Saved copy may be out of date"),
  backfilling: msg("Syncing earlier messages"),
  never: msg("No saved history yet"),
  denied: msg("Ask the host owner to approve this device key."),
  unavailable: msg("Saved history unavailable. Retry later."),
  missing: msg("Output unavailable"),
};
const blobStatuses = {
  pending: msg("Output pending"),
  missing: msg("Output unavailable"),
  quota: msg("Storage limit reached"),
  available: msg("Show full output"),
};

export function historyLines(
  reader: ReturnType<typeof createHistoryReader>,
  view: HistoryView,
  resolve: (key: string) => string,
  readLink: (label: string) => Promise<string | undefined>,
) {
  type Line = { key: string; text: string; activate?: (() => void) | undefined; copy?: boolean };
  const lines: Line[] = [];
  const load = () => void reader.load(view.threadId);
  if (view.status === "closed")
    return [{ key: "open", text: resolve(statuses.closed), activate: load }] as Line[];
  if (!view.threadId && view.status !== "loading") {
    const label = resolve(msg("Paste saved thread link"));
    lines.push({
      key: "link",
      text: label,
      activate: () => void reader.openLink(() => readLink(label)),
    });
  }
  lines.push({ key: "close", text: resolve(msg("Close")), activate: reader.close });
  if (view.threadId)
    lines.push({ key: "list", text: resolve(msg("Threads")), activate: () => void reader.load() });
  lines.push({ key: "status", text: resolve(statuses[view.status]) });
  if (view.device) lines.push({ key: "device", text: view.device, copy: true });
  if (view.savedAt)
    lines.push({
      key: "saved",
      text:
        DateTime.toDateUtc(DateTime.makeUnsafe(view.savedAt)).toLocaleString() +
        " · " +
        ((view.bytes ?? 0) / 1048576).toFixed(2) +
        " MiB",
    });
  if (view.status !== "loading")
    lines.push({
      key: "next",
      text: resolve(view.hasMore ? msg("Load more") : msg("Refresh")),
      activate: load,
    });
  for (const row of view.rows) {
    const { record } = row;
    const open = () => void reader.load(record.threadId);
    lines.push({
      key: row.key,
      text: row.text,
      activate: record.kind === "thread" ? open : undefined,
    });
    if (row.truncated)
      lines.push({ key: row.key + "-truncated", text: resolve(msg("Truncated by provider")) });
    if (record.blob) {
      lines.push({
        key: row.key + "-output",
        text: row.expanded ?? resolve(blobStatuses[record.blob.status]),
        activate: row.expanded
          ? undefined
          : record.blob.status === "available"
            ? () => void reader.load(record.threadId, row)
            : load,
      });
    }
  }
  return lines;
}
