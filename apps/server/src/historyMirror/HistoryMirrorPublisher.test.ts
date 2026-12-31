import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type HistoryMirrorBatch,
  type HistoryMirrorPending,
} from "@t3tools/contracts/historyMirror";
import {
  importHistoryMirrorKey,
  openHistoryMirrorContent,
} from "@t3tools/shared/historyMirrorCrypto";
import {
  historyDevice,
  historyKey,
  historyBlobId,
  readHistoryContent,
} from "@t3tools/shared/historyMirrorDevice";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as HistoryMirrorPublisher from "./HistoryMirrorPublisher.ts";

const environmentId = EnvironmentId.make("environment-1");

const audience = { owner: "owner", hostKey: "key", environmentId };
const device = historyDevice(new Uint8Array(32).fill(5), audience).device;
const mirror = {
  epoch: undefined as string | undefined,
  batches: [] as Array<HistoryMirrorBatch>,
  acknowledged: 0,
  pending: [] as Array<HistoryMirrorPending>,
  failOutput: true,
  backfill: null as HistoryMirrorBatch["backfill"],
  failing: false,
};

const layerTest = HistoryMirrorPublisher.layer.pipe(
  Layer.provide(
    Layer.succeed(HistoryMirrorPublisher.HistoryMirrorSink, {
      audience: Effect.succeed({ ...audience, devices: [device] }),
      state: Effect.sync(() => ({
        access: mirror.epoch
          ? { ...audience, devices: [device], epoch: mirror.epoch, epochs: [mirror.epoch] }
          : undefined,
        acknowledgedSequence: mirror.acknowledged,
        pending: mirror.pending,
        backfill: mirror.backfill,
      })),
      upload: (batch) =>
        Effect.suspend(() => {
          if (mirror.failing) {
            return Effect.fail(
              new HistoryMirrorPublisher.HistoryMirrorSinkError({ cause: "down" }),
            );
          }
          if (batch.configure) mirror.epoch = batch.configure.epoch;
          if (batch.output) {
            if (mirror.failOutput)
              return Effect.fail(
                new HistoryMirrorPublisher.HistoryMirrorSinkError({ cause: "interrupted" }),
              );
            mirror.pending = [];
          }
          for (const record of batch.records) {
            if (record.blob?.status === "pending")
              mirror.pending.push({ ...record, blob: record.blob });
          }
          mirror.batches.push(batch);
          mirror.acknowledged = batch.throughSequence;
          mirror.backfill = batch.backfill;
          return Effect.void;
        }),
    }),
  ),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  ),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-history-mirror-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("publishes changed rows once, sealed, and keeps output the host later prunes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const publisher = yield* HistoryMirrorPublisher.HistoryMirrorPublisher;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    let version = 0;
    const event = (type: string, payload: Record<string, unknown>) => {
      version += 1;
      return sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`event-${version}`}, 'thread', 'thread-1', ${version}, ${type},
          '2026-01-01T00:00:00.000Z', 'system', ${JSON.stringify(payload)}, '{}', 2
        )`;
    };
    const item = { id: "item-1", ordinal: 3, type: "command_execution", output: "secret output" };
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
      ) VALUES (
        'item-1', 'thread-1', 3, 'command_execution', 'completed',
        '2026-01-01T00:00:00.000Z', ${JSON.stringify(item)}
      )`;
    yield* event("turn-item.updated", item);
    yield* event("turn-item.updated", item);

    mirror.failing = true;
    assert.isTrue(Result.isFailure(yield* Effect.result(publisher.publishPending)));
    mirror.failing = false;
    assert.isTrue(Result.isFailure(yield* Effect.result(publisher.publishPending)));
    assert.strictEqual(mirror.pending.length, 1);
    assert.strictEqual(mirror.acknowledged, 2);
    mirror.failOutput = false;
    assert.strictEqual(yield* publisher.publishPending, 2);

    const records = mirror.batches.flatMap((batch) => batch.records);
    assert.deepStrictEqual(
      records.map((record) => [record.kind, record.id, record.revision, record.ordinal]),
      [["turn-item", "item-1", 2, 3]],
    );
    const key = yield* secrets
      .getOrCreateRandom("history-mirror-key", 32)
      .pipe(
        Effect.flatMap((bytes) =>
          Effect.promise(() => importHistoryMirrorKey(historyKey(bytes, audience, mirror.epoch!))),
        ),
      );
    const record = records[0]!;
    const object = mirror.batches.find((b) => b.output)?.output;
    assert.isDefined(object?.sealed);
    const raw = historyKey(
      yield* secrets.getOrCreateRandom("history-mirror-key", 32),
      audience,
      mirror.epoch!,
    );
    const output = readHistoryContent(raw, environmentId, record, object!.sealed!, true);
    assert.deepStrictEqual(JSON.parse(output), { output: item.output });
    assert.strictEqual(historyBlobId(raw, record, output), record.blob?.id);
    assert.throws(() =>
      readHistoryContent(raw, environmentId, { ...record, revision: 3 }, object!.sealed!, true),
    );
    assert.throws(() => readHistoryContent(raw, environmentId, record, object!.sealed!));
    const open = (identity: typeof record) =>
      Effect.tryPromise({
        try: () => openHistoryMirrorContent(key, environmentId, identity, record.sealed!),
        catch: () => "unreadable" as const,
      });
    assert.deepStrictEqual(JSON.parse(yield* open(record)), {
      id: "item-1",
      ordinal: 3,
      type: "command_execution",
      outputOmitted: true,
    });
    assert.isTrue(Result.isFailure(yield* Effect.result(open({ ...record, id: "item-2" }))));

    // Host retention deletes the step; a later publish must not remove it from the mirror.
    yield* sql`DELETE FROM orchestration_v2_projection_turn_items`;
    yield* event("turn-item.updated", item);
    // A deleted thread is removed.
    yield* event("thread.deleted", { id: "thread-1" });
    mirror.batches.length = 0;
    assert.strictEqual(yield* publisher.publishPending, 4);
    assert.deepStrictEqual(
      mirror.batches.flatMap((batch) => batch.records),
      [
        {
          kind: "thread",
          id: "thread-1",
          threadId: record.threadId,
          revision: 4,
          epoch: mirror.epoch,
          ordinal: null,
          sealed: null,
        },
      ],
    );

    // Events the mirror never saw were pruned, so the rows that still exist are sent again. A
    // row of a deleted thread must not come back.
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES
        ('message-1', 'thread-2', 'user', 0, '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z', '{"id":"message-1"}'),
        ('message-2', 'thread-1', 'user', 0, '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z', '{"id":"message-2"}')`;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, deleted_at, payload_json
      ) VALUES (
        'thread-1', 'project-1', 'Gone', 'codex', 'full-access', 'default',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}'
      )`;
    yield* sql`
      INSERT INTO orchestration_v2_projection_metadata
        (projection_name, schema_version, last_sequence, updated_at)
      VALUES ('event-log-pruned-through', 1, 9, '2026-01-01T00:00:00.000Z')`;
    yield* sql`
      INSERT INTO orchestration_events (
        sequence, event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
        actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        9, 'event-9', 'thread', 'thread-2', 1, 'thread.created', '2026-01-01T00:00:00.000Z',
        'system', '{}', '{}', 2
      )`;
    mirror.batches.length = 0;
    assert.strictEqual(yield* publisher.publishPending, 9);
    assert.deepStrictEqual(
      mirror.batches
        .flatMap((batch) => batch.records)
        .map((entry) => [entry.kind, entry.id, entry.sealed === null]),
      [
        ["thread", "thread-1", true],
        ["message", "message-1", false],
      ],
    );
    assert.isNull(mirror.backfill);
  }).pipe(Effect.provide(layerTest)),
);
