import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import type * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import type {
  HistoryMirrorBatch,
  HistoryMirrorChanges,
  HistoryMirrorState,
} from "@t3tools/contracts/historyMirror";
import * as Effect from "effect/Effect";

import * as HistoryMirrorStore from "./HistoryMirrorStore.ts";

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

export class HistoryMirrorObject extends Cloudflare.DurableObject<
  HistoryMirrorObject,
  {
    readonly state: () => Call<HistoryMirrorState>;
    readonly publish: (batch: HistoryMirrorBatch) => Call<HistoryMirrorState>;
    readonly changes: (query: {
      readonly after: number;
      readonly threadId?: string | undefined;
    }) => Call<HistoryMirrorChanges>;
    readonly clear: () => Call<void>;
  }
>()("HistoryMirrorObject") {}

export const layer = HistoryMirrorObject.make(
  Effect.gen(function* () {
    const durable = yield* Cloudflare.DurableObjectState;
    // Only the per-object inner Effect may access storage.
    return Effect.gen(function* () {
      const layerSql = SqliteClient.layer({ storage: durable.raw.storage });
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(layerSql), Effect.orDie);
      yield* run(HistoryMirrorStore.migrate);
      return {
        state: () => run(HistoryMirrorStore.state),
        publish: (batch: HistoryMirrorBatch) => run(HistoryMirrorStore.publish(batch)),
        changes: (query: { readonly after: number; readonly threadId?: string | undefined }) =>
          run(HistoryMirrorStore.changes(query)),
        clear: () => run(HistoryMirrorStore.clear),
      };
    });
  }),
);
