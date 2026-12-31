import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HistoryMirrorBatch,
  HistoryMirrorChanges,
  HistoryMirrorState,
  HistoryMirrorRead,
} from "@t3tools/contracts/historyMirror";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import { relayResourceNameForStage } from "../deploymentConfig.ts";
import * as HistoryMirrorStore from "./HistoryMirrorStore.ts";

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

export class HistoryMirrorObject extends Cloudflare.DurableObject<
  HistoryMirrorObject,
  {
    readonly state: () => Call<HistoryMirrorState>;
    readonly publish: (batch: HistoryMirrorBatch) => Call<HistoryMirrorState>;
    readonly changes: (
      environmentId: string,
      userId: string,
      query: HistoryMirrorRead,
    ) => Call<HistoryMirrorChanges | null>;
    readonly clear: () => Call<void>;
  }
>()("HistoryMirrorObject") {}

export const layer = HistoryMirrorObject.make(
  Effect.gen(function* () {
    const durable = yield* Cloudflare.DurableObjectState;
    const { stage } = yield* Alchemy.Stack;
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(
      yield* Cloudflare.R2.Bucket("HistoryArchive", {
        name: relayResourceNameForStage("t3-code-history", stage),
      }),
    );
    // Only the per-object inner Effect may access storage.
    return Effect.gen(function* () {
      const layerSql = SqliteClient.layer({ storage: durable.raw.storage });
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(layerSql), Effect.orDie);
      const key = (id: string) => durable.raw.id.toString() + "/" + id;
      const archive = {
        put: (id: string, value: string) => bucket.put(key(id), value),
        get: (id: string) =>
          bucket
            .get(key(id))
            .pipe(Effect.flatMap((obj) => (obj === null ? Effect.succeed(null) : obj.text()))),
        remove: (ids: string[]) => bucket.delete(ids.map(key)),
      };
      const serialize = (yield* Semaphore.make(1)).withPermits(1);
      const schedule = Effect.gen(function* () {
        if ((yield* durable.storage.getAlarm()) === null)
          yield* durable.storage.setAlarm((yield* Clock.currentTimeMillis) + 1000);
      });
      yield* run(HistoryMirrorStore.migrate);
      return {
        state: () => run(HistoryMirrorStore.state),
        publish: (batch: HistoryMirrorBatch) =>
          run(HistoryMirrorStore.publish(batch, archive)).pipe(
            Effect.tap((result) =>
              result.cleanup || batch.records.length ? schedule : Effect.void,
            ),
            serialize,
          ),
        changes: (environmentId: string, userId: string, query: HistoryMirrorRead) =>
          run(HistoryMirrorStore.read(EnvironmentId.make(environmentId), userId, query, archive)),
        clear: () => run(HistoryMirrorStore.clear).pipe(Effect.andThen(schedule), serialize),
        alarm: () =>
          run(
            HistoryMirrorStore.cleanup(archive).pipe(
              Effect.flatMap((more) =>
                more ? Effect.succeed(true) : HistoryMirrorStore.compact(archive),
              ),
            ),
          ).pipe(
            Effect.flatMap((more) => (more ? schedule : Effect.void)),
            Effect.catchCause(() =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((now) => durable.storage.setAlarm(now + 60000)),
              ),
            ),
            serialize,
          ),
      };
    });
  }),
);
