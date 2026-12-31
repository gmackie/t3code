import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
  repositoryIdentityResolverTestLayer,
} from "../../testkit/PullRequestFixtures.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as EventSink from "./EventSink.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";

const NOW = DateTime.makeUnsafe("2026-08-28T12:00:00.000Z");

const seedFinished = (
  id: string,
  thread: Partial<OrchestrationV2AppThread>,
  status: OrchestrationV2Run["status"] = "completed",
) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make(id);
    yield* sink.write({
      events: [
        threadCreatedEvent(`${id}:created`, makeThread(threadId, NOW, thread)),
        runEvent(
          `${id}:run`,
          "run.created",
          makeRun(threadId, RunId.make(`run:${id}`), NOW, { status, completedAt: NOW }),
        ),
      ],
    });
  });

it.effect("settles finished agent and autolab threads while auto-settlement is off", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
    const sweeps = yield* Queue.unbounded<void>();
    const database = SqlitePersistence.layerMemory;
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: "agent-work-settlement" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      {
        databaseLayer: database,
        wrapProjectionStore: (store) => ({
          ...store,
          getSettlementCandidates: (threadId) =>
            Queue.offer(sweeps, undefined).pipe(
              Effect.andThen(store.getSettlementCandidates(threadId)),
            ),
        }),
      },
    ).pipe(Layer.provide(NodeCrypto.layerDigest));
    const layer = Layer.mergeAll(
      ProjectStore.layer,
      PendingSettleScripts.layer,
      gitManagerTestLayer(),
      pullRequestServiceTestLayer(),
      repositoryIdentityResolverTestLayer(),
      ServerSettings.layerTest({
        sidebarAutoSettleAfterDays: null,
        sidebarAutoSettleOnMerge: false,
      }),
      Layer.succeed(TerminalManager.TerminalManager, {
        hasActiveSubprocess: () => Effect.succeed(false),
      } as unknown as TerminalManager.TerminalManager["Service"]),
      Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
        runForThread: () => Effect.succeed({ status: "no-script" as const }),
      }),
      Layer.succeed(ServerActivation.ServerActivation, Effect.void),
    ).pipe(
      Layer.provideMerge(runtime),
      Layer.provideMerge(database),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    yield* Effect.gen(function* () {
      yield* seedFinished("agent", { createdBy: "agent", creationSource: "mcp" });
      yield* seedFinished("agent-failed", { createdBy: "agent", creationSource: "mcp" }, "failed");
      yield* seedFinished("autolab", { completionPolicy: "autolab" });
      yield* seedFinished("autolab-failed", { completionPolicy: "autolab" }, "failed");
      yield* seedFinished("user", {});

      const service = yield* ThreadSettlementService.make;
      yield* service.start();
      yield* Queue.take(sweeps);
      yield* service.drain;

      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const settled = yield* Effect.filter(
        ["agent", "agent-failed", "autolab", "autolab-failed", "user"],
        (id) =>
          projections
            .getThread(ThreadId.make(id))
            .pipe(Effect.map((thread) => thread.settledOverride === "settled")),
      );
      expect(settled).toEqual(["agent", "autolab"]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);
