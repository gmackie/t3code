import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HistoryMirrorRecord } from "@t3tools/contracts/historyMirror";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";

import { accountHistoryMirror, hostHistoryMirror } from "../http/historyMirrorApi.ts";
import * as HistoryMirrorStore from "./HistoryMirrorStore.ts";
import * as HistoryMirrors from "./HistoryMirrors.ts";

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
        Effect.flip(accountHistoryMirror(mirrors, links, "stranger", environmentId, { after: 0 })),
      ]);
      expect(refused.map((error) => error._tag)).toEqual([
        "Unauthorized",
        "Unauthorized",
        "Unauthorized",
      ]);
      expect(opened).toEqual([]);
      yield* accountHistoryMirror(mirrors, links, "owner", environmentId, { after: 0 });
      expect(opened).toEqual([HistoryMirrors.historyMirrorName(host)]);
    }),
  );
});
