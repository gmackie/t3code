import { assert, it } from "@effect/vitest";
import { EventId, MessageId, RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const { layerAll: layerTest } = makePersistenceLayers();

it.effect.each(["capacity returns", "run changes", "writer cancelled"] as const)(
  "retains full-disk events until %s",
  (scenario) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const eventStore = yield* EventStore.EventStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:disk-full"), now);
      const run = makeRun(thread.id, RunId.make("run:disk-full"), now, {
        activeAttemptId: RunAttemptId.make("attempt:disk-full"),
        status: "running",
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:disk-full:created", thread),
          runEvent("event:disk-full:run", "run.created", run),
        ],
      });
      const baselineSequence = yield* sink.latestSequence();
      const marker = threadCreatedEvent(
        "event:disk-full:marker",
        makeThread(ThreadId.make("thread:disk-full:marker"), now),
      );
      const published = yield* sink.stream({ afterSequence: baselineSequence }).pipe(
        Stream.takeUntil((stored) => stored.event.id === marker.id),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );
      const pages = yield* sql<{ page_count: number }>`PRAGMA page_count`;
      assert.isDefined(pages[0]);
      yield* sql.unsafe(`PRAGMA max_page_count = ${pages[0].page_count}`);
      const update: OrchestrationV2DomainEvent = {
        id: EventId.make("event:disk-full:updated"),
        type: "thread.metadata-updated",
        threadId: thread.id,
        occurredAt: now,
        payload: { ...thread, title: "Recovered " + "x".repeat(100_000) },
      };
      const completion: OrchestrationV2DomainEvent = {
        id: EventId.make("event:disk-full:completed"),
        type: "run.updated",
        threadId: thread.id,
        occurredAt: now,
        payload: { ...run, status: "completed", completedAt: now },
      };
      const pending = yield* sink
        .writeIfRunCurrent({
          threadId: thread.id,
          runId: run.id,
          activeAttemptId: RunAttemptId.make("attempt:disk-full"),
          expectedStatus: "running",
          events: [update, completion],
        })
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("2 seconds");
      assert.isUndefined(pending.pollUnsafe());
      assert.equal(yield* sink.latestSequence(), baselineSequence);
      assert.equal((yield* projections.getThreadProjection(thread.id)).runs[0]?.status, "running");
      if (scenario === "writer cancelled") {
        yield* Fiber.interrupt(pending);
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(pending)));
      }
      yield* sql`PRAGMA max_page_count = 1073741823`;
      const replacement: OrchestrationV2DomainEvent = {
        ...completion,
        id: EventId.make("event:disk-full:replacement"),
        payload: { ...run, activeAttemptId: RunAttemptId.make("attempt:disk-full:new") },
      };
      if (scenario === "run changes") yield* sink.write({ events: [replacement] });
      yield* TestClock.adjust("1 second");
      if (scenario !== "writer cancelled") {
        const result = yield* Fiber.join(pending);
        assert.equal(result.committed, scenario === "capacity returns");
        assert.lengthOf(result.storedEvents, scenario === "capacity returns" ? 2 : 0);
      }
      yield* sink.write({ events: [marker] });
      const expected =
        scenario === "capacity returns"
          ? [update.id, completion.id, marker.id]
          : scenario === "run changes"
            ? [replacement.id, marker.id]
            : [marker.id];
      const history = yield* eventStore
        .read({ afterSequence: baselineSequence })
        .pipe(Stream.runCollect);
      assert.deepEqual(
        history.map((stored) => stored.event.id),
        expected,
      );
      assert.deepEqual(
        Array.from(yield* Fiber.join(published), (stored) => stored.event.id),
        expected,
      );
      assert.equal(
        (yield* projections.getThreadProjection(thread.id)).runs[0]?.status,
        scenario === "capacity returns" ? "completed" : "running",
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
);

// Single progress events take the grouped writer, and provider batches their own transaction.
it.effect.each(["progress", "provider batch"] as const)(
  "retains a full-disk %s write until capacity returns",
  (path) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const eventStore = yield* EventStore.EventStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:disk-full-progress"), now);
      yield* sink.write({ events: [threadCreatedEvent("event:progress:created", thread)] });
      const baselineSequence = yield* sink.latestSequence();
      const pages = yield* sql<{ page_count: number }>`PRAGMA page_count`;
      assert.isDefined(pages[0]);
      yield* sql.unsafe(`PRAGMA max_page_count = ${pages[0].page_count}`);
      const event = messageUpdatedEvent(
        "event:progress:message",
        makeMessage(thread.id, MessageId.make("message:progress"), now, {
          text: "x".repeat(100_000),
        }),
      );
      const write = sink.write({ events: [event] });
      const pending = yield* (path === "progress" ? write : sink.withProviderBatch(write)).pipe(
        Effect.forkScoped,
      );
      yield* TestClock.adjust("2 seconds");
      assert.isUndefined(pending.pollUnsafe());
      assert.equal(yield* sink.latestSequence(), baselineSequence);
      yield* sql`PRAGMA max_page_count = 1073741823`;
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(pending);
      const history = yield* eventStore
        .read({ afterSequence: baselineSequence })
        .pipe(Stream.runCollect);
      assert.deepEqual(
        history.map((stored) => stored.event.id),
        [event.id],
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
);

it.effect("propagates SQL errors other than full storage without retrying", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    yield* sql`DROP TABLE orchestration_events`;
    const result = yield* Effect.exit(
      sink.write({
        events: [
          threadCreatedEvent(
            "event:missing-table",
            makeThread(ThreadId.make("thread:missing-table"), now),
          ),
        ],
      }),
    );
    assert.isTrue(Exit.isFailure(result));
  }).pipe(Effect.provide(Layer.fresh(layerTest))),
);
