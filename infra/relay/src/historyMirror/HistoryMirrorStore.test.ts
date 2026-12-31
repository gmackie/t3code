import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HistoryMirrorRecord } from "@t3tools/contracts/historyMirror";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";

import { accountHistoryMirror, hostHistoryMirror } from "../http/historyMirrorApi.ts";
import * as HistoryMirrorStore from "./HistoryMirrorStore.ts";
import * as HistoryMirrors from "./HistoryMirrors.ts";

const request = { device: "", proof: "", nonce: "", issuedAt: 0, after: 0 };
const environmentId = EnvironmentId.make("environment-1");

const record = (
  kind: HistoryMirrorRecord["kind"],
  id: string,
  revision: number,
  sealed: string | null = `${id}@${revision}`,
): HistoryMirrorRecord => ({
  kind,
  id,
  threadId: ThreadId.make("thread-1"),
  revision,
  ordinal: null,
  sealed,
});

const publish = (records: ReadonlyArray<HistoryMirrorRecord>, throughSequence: number) =>
  HistoryMirrorStore.publish({
    version: 1,
    environmentId,
    throughSequence,
    backfill: null,
    records,
  });

const read = (after: number) =>
  Effect.map(HistoryMirrorStore.changes({ after }), (page) => ({
    ...page,
    records: page.records.map((entry) => [entry.id, entry.sealed?.length ?? null]),
  }));

const withStore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  HistoryMirrorStore.migrate.pipe(
    Effect.andThen(effect),
    Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
  );

describe("HistoryMirrorStore", () => {
  it.effect("never regresses a record and forgets a removed thread", () =>
    withStore(
      Effect.gen(function* () {
        // Larger than one stored part, and than one page.
        const large = "x".repeat(1_500_000);
        yield* publish([record("message", "a", 5, large), record("message", "b", 5)], 5);
        yield* publish([record("message", "b", 3, "stale")], 3);
        const first = yield* read(0);
        expect(first.records).toEqual([["a", large.length]]);
        expect(first.hasMore).toBe(true);
        const second = yield* read(first.cursor);
        expect(second.records).toEqual([["b", 3]]);
        expect((yield* HistoryMirrorStore.state).acknowledgedSequence).toBe(5);

        yield* publish([record("thread", "thread-1", 9, null)], 9);
        yield* publish([record("message", "late", 10)], 10);
        // A reader holding an old cursor learns the thread is gone, and nothing comes back.
        expect((yield* read(second.cursor)).records).toEqual([["thread-1", null]]);
        expect((yield* read(0)).records).toEqual([["thread-1", null]]);
      }),
    ),
  );

  it.effect("keeps the newest page while paging a long history across a rewind", () =>
    withStore(
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-1");
        const rows = Array.from({ length: 250 }, (_, n) => ({
          ...record("message", "m-" + n, 1),
          runId: n >= 240 ? "later" : "earlier",
        }));
        yield* publish(rows, 1);
        const newest = yield* HistoryMirrorStore.changes({ threadId, after: 0, before: 0 });
        expect(newest.records[0]?.id).toBe("m-249");
        expect(newest.records.length).toBe(200);
        const older = yield* HistoryMirrorStore.changes({
          threadId,
          after: newest.cursor,
          before: newest.before,
        });
        expect(older.records.at(-1)?.id).toBe("m-0");
        expect(older.hasMore).toBe(false);
        yield* publish([record("run", "later", 2, null)], 2);
        yield* publish([record("run", "later", 2), ...rows.slice(-10)], 2);
        const rewind = yield* HistoryMirrorStore.changes({
          threadId,
          after: newest.cursor,
          before: newest.before,
        });
        expect(rewind.records.map((r) => [r.id, r.sealed])).toEqual([["later", null]]);
        expect(rewind.before).toBe(newest.before);
        const repaired = yield* HistoryMirrorStore.changes({ threadId, after: 9999 });
        expect(repaired.reset).toBe(true);
        expect(repaired.records.some((r) => r.runId === "later")).toBe(false);
      }),
    ),
  );

  it.effect("lets only the host write and only its linked account read", () =>
    Effect.gen(function* () {
      const opened: Array<string> = [];
      const touch = (owner: HistoryMirrors.HistoryMirrorOwner) =>
        Effect.sync(() => {
          opened.push(HistoryMirrors.historyMirrorName(owner));
          return {
            acknowledgedSequence: 0,
            backfill: null,
            records: [],
            cursor: 0,
            hasMore: false,
          };
        });
      // Refused calls must not reach a mirror at all.
      const mirrors = { state: touch, publish: touch, changes: touch };
      const host = { environmentId, environmentPublicKey: "key-1" };
      const links = {
        getForUser: ({ userId }: { readonly userId: string }) =>
          Effect.succeed(userId === "owner" ? ({ environmentPublicKey: "key-1" } as never) : null),
      };
      const refused = yield* Effect.all([
        Effect.flip(hostHistoryMirror(mirrors, host, "environment-2")),
        Effect.flip(
          hostHistoryMirror(mirrors, host, environmentId, {
            version: 1,
            environmentId: EnvironmentId.make("environment-2"),
            throughSequence: 1,
            backfill: null,
            records: [],
          }),
        ),
        Effect.flip(accountHistoryMirror(mirrors, links, "stranger", environmentId, request)),
      ]);
      expect(refused.map((error) => error._tag)).toEqual([
        "Unauthorized",
        "Unauthorized",
        "Unauthorized",
      ]);
      expect(opened).toEqual([]);
      yield* accountHistoryMirror(mirrors, links, "owner", environmentId, request);
      expect(opened).toEqual([HistoryMirrors.historyMirrorName(host)]);
    }),
  );
});
