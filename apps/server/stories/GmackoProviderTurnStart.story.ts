import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, type ProviderSessionId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { type ProviderAuthState } from "@t3tools/contracts/providerSetup";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  WORKSPACE_MISSING_ERROR_CODE,
  missingWorkspaceMessage,
} from "@t3tools/contracts/orchestrationV2";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import {
  withCheckpointRestoreReservation,
  withWorkspaceLease,
} from "../src/workspace/workspaceLease.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

/** An instance that only accepts `/logout`; anything else a turn start asks of it is a bug. */
const signOutInstance = (
  instanceId: ProviderInstanceId,
  signedOut: Array<ProviderInstanceId>,
): ProviderInstance => {
  const unexpected = () => Effect.die("only sign-out is expected");
  const idle: ProviderAuthState = {
    instanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
  };
  const driverKind = ProviderDriverKind.make(instanceId);
  return {
    instanceId,
    driverKind,
    displayName: undefined,
    enabled: true,
    continuationIdentity: { driverKind, continuationKey: instanceId },
    snapshot: {
      resolveMaintenance: unexpected,
      getSnapshot: Effect.die("only sign-out is expected"),
      refresh: Effect.die("only sign-out is expected"),
      streamChanges: Stream.empty,
      applyUsageLimits: unexpected,
    },
    get orchestrationAdapter(): never {
      throw new Error("only sign-out is expected");
    },
    get textGeneration(): never {
      throw new Error("only sign-out is expected");
    },
    auth: {
      start: unexpected,
      complete: unexpected,
      cancel: unexpected,
      subscribe: () => Stream.empty,
      isLogoutPrompt: (text) => text.trim() === "/logout",
      logout: (stopSessions) =>
        stopSessions.pipe(
          Effect.map(() => {
            signedOut.push(instanceId);
            return idle;
          }),
        ),
    },
  };
};

// Cases the fork keeps beside upstream's ProviderTurnStart.story.ts.
describe("Spec: GMACKO provider turn startup", () => {
  it.effect(
    "moves a thread to its own session when its stored shared session serves another thread",
    () => {
      const first = Thread.ref("shared-session-first");
      const second = Thread.ref("shared-session-second");
      let shared: ProviderSessionId | null | undefined;
      let own: ProviderSessionId | null | undefined;
      return Story.make({
        name: "shared-session-split",
        providers: {
          opencode: {
            driver: "opencode",
            openedSessionCapabilities: { supportsMultipleProviderThreadsPerSession: false },
          },
        },
      })(
        Story.runningTurn(first, "First thread"),
        Story.emit(Provider.turnCompleted(first)),
        Story.projection(first, ({ providerThreads }) => {
          shared = providerThreads[0]?.providerSessionId;
        }),

        Story.when(Thread.create(second)),
        Story.projection(second, ({ providerThreads }) => {
          assert.isTrue(providerThreads.every((item) => item.providerSessionId === shared));
        }),
        Story.when(Thread.send(second, "Second thread")),
        Story.turnStarts(second, "Second thread"),
        Story.emit(Provider.turnCompleted(second)),
        Story.projection(second, ({ providerThreads }) => {
          own = providerThreads[0]?.providerSessionId;
          assert.isString(own);
          assert.notEqual(own, shared);
        }),

        Story.when(Thread.send(second, "Second thread again")),
        Story.turnStarts(second, "Second thread again"),
        Story.emit(Provider.turnCompleted(second)),
        Story.runs(second, ["completed", "completed"]),
        Story.projection(second, ({ providerThreads }) => {
          assert.deepEqual(
            providerThreads.map((item) => item.providerSessionId),
            [own],
          );
        }),
      );
    },
  );

  it.effect.each([true, false])(
    "delivers a handoff into the native session when a compaction made room for it (compacted = %s)",
    (compacted) => {
      const parent = Thread.ref("compacted-parent");
      const fork = Thread.ref("compacted-fork");
      return Story.make({ name: "compacted-handoff-budget" })(
        Story.runningTurn(parent, "Read everything"),
        // Alone this fills the default context window.
        Story.emit(Provider.assistantMessage(parent, "x".repeat(480_000))),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(parent, "Carry on")),
        Story.turnStarts(parent, "Carry on"),
        compacted
          ? Story.emit(
              Provider.turnItem(parent, {
                id: "native-compaction",
                type: "compaction",
                driver: ProviderDriverKind.make("codex"),
                status: "completed",
              }),
            )
          : [],
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, fork)),
        Story.when(Thread.send(fork, "Prototype it")),
        Story.call(Provider.forkThread, { threadId: fork }),
        Story.succeed(Provider.forkThread),
        Story.turnStarts(fork, "Prototype it"),
        Story.emit(Provider.assistantMessage(fork, "FORK_FINDING")),
        Story.emit(Provider.turnCompleted(fork)),
        Story.when(Thread.mergeBack(fork, parent)),

        Story.when(Thread.send(parent, "Apply the findings")),
        Story.turnStarts(parent, /FORK_FINDING[\s\S]*Apply the findings$/),
        // Counting the replaced transcript would find no room and abandon the native session.
        Story.projection(parent, ({ providerThreads }) => {
          assert.equal(
            providerThreads[0]?.nativeThreadRef?.nativeId,
            `native:codex:${parent}${compacted ? "" : ":fresh-1"}`,
          );
        }),
      );
    },
  );

  it.effect.each([
    { async: false, exitCode: 0, starts: true },
    { async: false, exitCode: 1, starts: false },
    { async: true, exitCode: 1, starts: true },
  ])(
    "runs pending worktree setup before the provider (async = $async, exit code = $exitCode)",
    ({ async, exitCode, starts }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const worktreePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pending-setup-" });
        const thread = Thread.ref("pending-setup");
        const setups: Array<string | null | undefined> = [];
        let pending = true;
        yield* Story.make({
          name: "pending-setup",
          worktreeSetup: {
            pending: () =>
              Effect.sync(() =>
                pending
                  ? {
                      worktreePath,
                      project: {
                        id: ProjectId.make("project:pending-setup"),
                        title: "Workspace",
                        workspaceRoot: worktreePath,
                        defaultModelSelection: null,
                        scripts: [],
                        createdAt: "2026-01-01T00:00:00.000Z",
                        updatedAt: "2026-01-01T00:00:00.000Z",
                        deletedAt: null,
                      },
                    }
                  : undefined,
              ),
            run: (input) =>
              Effect.sync(() => {
                pending = false;
                setups.push(input.worktreePath);
                return {
                  status: "started" as const,
                  scriptId: "setup",
                  scriptName: "Setup",
                  scriptCommand: "setup",
                  terminalId: "setup-test",
                  cwd: worktreePath,
                  async,
                  completion: Effect.succeed({ exitCode, durationMs: 0 }),
                };
              }),
          },
        })(
          Story.when(Thread.create(thread, { worktreePath })),
          Story.when(Thread.send(thread, "Continue")),
          starts ? Story.turnStarts(thread, "Continue") : [],
          Story.runs(thread, [starts ? "running" : "failed"]),
          Story.projection(thread, ({ turnItems }) => {
            assert.deepEqual(setups, [worktreePath]);
            const error = turnItems.findLast((item) => item.type === "error");
            assert.equal(error?.title, starts ? undefined : "Couldn't set up restored workspace");
            assert.equal(
              error?.failure.message,
              starts ? undefined : `Setup script exited with 1 in '${worktreePath}'.`,
            );
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("offers workspace recovery once a missing worktree cannot be recreated", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // Not a repository, so Git cannot recreate the worktree.
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workspace-gone-" });
      const worktreesDirectory = `${workspaceRoot}/worktrees`;
      const worktreePath = `${worktreesDirectory}/project/removed`;
      const thread = Thread.ref("workspace-gone");
      yield* Story.make({
        name: "workspace-gone",
        settings: { worktreesDirectory },
        projectWorkspaceRoot: workspaceRoot,
      })(
        Story.when(Thread.create(thread, { worktreePath, branch: "feature/restore" })),
        Story.when(Thread.send(thread, "Continue")),
        ...[1, 2, 4, 8].flatMap((seconds) => [
          Story.runs(thread, ["starting"]),
          Story.advance(`${seconds} seconds`),
        ]),
        Story.runs(thread, ["failed"]),
        Story.projection(thread, ({ providerTurns, turnItems }) => {
          assert.isEmpty(providerTurns);
          const error = turnItems.findLast((item) => item.type === "error");
          const failure = error?.failure;
          assert.equal(error?.title, "Couldn't recreate thread workspace");
          assert.equal(failure?.code, WORKSPACE_MISSING_ERROR_CODE);
          assert.equal(failure?.message, missingWorkspaceMessage(worktreePath));
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "stops a turn that a steering restart superseded before reusing the conversation",
    () => {
      const thread = Thread.ref("superseded-turn");
      return Story.make({ name: "superseded-turn" })(
        Story.runningTurn(thread, "Original request"),
        Story.when(Thread.restart(thread, "Steer it")),
        Story.call(Provider.interruptTurn, { threadId: thread }),
        Story.succeed(Provider.interruptTurn),
        Story.advance("2 seconds"),
        Story.when(Thread.stop(thread)),
        Story.call(Provider.interruptTurn, { threadId: thread }),
        Story.succeed(Provider.interruptTurn),
        Story.advance("2 seconds"),
        // Neither the restart nor Stop got a confirmation for the first attempt's turn.
        Story.runs(thread, ["interrupted"]),
        Story.projection(thread, ({ attempts, providerTurns }) => {
          assert.deepEqual(
            attempts.map((attempt) => attempt.status),
            ["superseded", "interrupted"],
          );
          assert.equal(providerTurns[0]?.status, "running");
        }),

        Story.when(Thread.send(thread, "Carry on")),
        Story.call(Provider.interruptTurn, { threadId: thread, requestRuntimeRestart: true }),
        Story.succeed(Provider.interruptTurn),
        Story.turnStarts(thread, /Carry on$/),
        Story.runs(thread, ["interrupted", "running"]),
        Story.projection(thread, ({ providerTurns }) => {
          assert.equal(providerTurns[0]?.status, "interrupted");
        }),
      );
    },
  );

  it.effect.each([true, false])(
    "stops a turn its failed run left running before reusing the conversation (stops = %s)",
    (stops) => {
      const thread = Thread.ref("abandoned-turn");
      const other = Thread.ref("abandoned-turn-other");
      const interruptFails = Story.fail(
        Provider.interruptTurn,
        Provider.interruptError("the provider did not answer"),
      );
      return Story.make({ name: "abandoned-turn" })(
        Story.runningTurn(thread, "Original request"),
        // The process dies without ending the turn, and another thread reopens the shared session.
        Story.emit(Provider.streamFailed(thread, { cause: "provider process exited" })),
        Story.call(Provider.interruptTurn, { threadId: thread }),
        interruptFails,
        Story.runningTurn(other, "Other work"),
        Story.runs(thread, ["failed"]),
        Story.projection(thread, ({ providerTurns }) => {
          assert.equal(providerTurns[0]?.status, "running");
        }),

        Story.when(Thread.send(thread, "Try again")),
        Story.call(Provider.interruptTurn, { threadId: thread, requestRuntimeRestart: true }),
        stops
          ? [Story.succeed(Provider.interruptTurn), ...Story.turnStarts(thread, /Try again$/)]
          : [
              interruptFails,
              ...[1, 2, 4, 8].flatMap((seconds) => [
                Story.advance(`${seconds} seconds`),
                Story.call(Provider.interruptTurn, { threadId: thread }),
                interruptFails,
              ]),
            ],
        Story.runs(thread, ["failed", stops ? "running" : "failed"]),
        Story.projection(thread, ({ providerThreads, providerTurns, turnItems }) => {
          assert.equal(providerTurns[0]?.status, stops ? "interrupted" : "running");
          assert.lengthOf(providerThreads, 1);
          assert.equal(
            turnItems.some((item) => item.title === "Provider turn recovery failed"),
            !stops,
          );
        }),
      );
    },
  );

  // regression: #12341 a turn start overlapping a checkpoint restore wrote into the checkout
  it.effect.each([
    { folder: ".", stopped: false },
    { folder: "packages/app", stopped: false },
    { folder: ".", stopped: true },
  ])(
    "waits for a checkpoint restore that covers $folder, then reads the run again (stopped = $stopped)",
    ({ folder, stopped }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "t3-restore-overlap-" });
        const worktreePath = path.join(checkout, folder);
        yield* fs.makeDirectory(worktreePath, { recursive: true });
        const reserved = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const restore = yield* withCheckpointRestoreReservation(
          fs,
          path,
          checkout,
          Deferred.succeed(reserved, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(reserved);
        const thread = Thread.ref("restore-overlap");
        yield* Story.make({ name: "restore-overlap" })(
          Story.when(Thread.create(thread, { worktreePath })),
          Story.when(Thread.send(thread, "Continue")),
          // Without the reservation the session would already be open and the run running.
          Story.runs(thread, ["starting"]),
          stopped ? Story.when(Thread.stop(thread)) : [],
          Story.projection(thread, () => {
            Deferred.doneUnsafe(release, Exit.void);
          }),
          Story.advance("1 millis"),
          stopped ? [] : Story.turnStarts(thread, "Continue"),
          Story.runs(thread, [stopped ? "interrupted" : "running"]),
        );
        yield* Fiber.join(restore);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps cleanup out of the worktree until the run is running", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const worktreePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-startup-lease-" });
      const opening = yield* Deferred.make<void>();
      const thread = Thread.ref("startup-lease");
      let cleaned = false;
      const cleanup = yield* Deferred.await(opening).pipe(
        Effect.andThen(
          withWorkspaceLease(
            worktreePath,
            Effect.sync(() => {
              cleaned = true;
            }),
          ),
        ),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Story.make({
        name: "startup-lease",
        providers: { codex: { driver: "codex", scriptOpenSession: true } },
      })(
        Story.when(Thread.create(thread, { worktreePath })),
        Story.when(Thread.send(thread, "Continue")),
        Story.call(Provider.openSession, { threadId: thread }),
        Story.projection(thread, () => {
          Deferred.doneUnsafe(opening, Exit.void);
        }),
        Story.advance("1 millis"),
        Story.projection(thread, () => assert.isFalse(cleaned)),
        Story.succeed(Provider.openSession),
        Story.turnStarts(thread, "Continue"),
        Story.runs(thread, ["running"]),
      );
      yield* Fiber.join(cleanup);
      assert.isTrue(cleaned);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails a run whose start gave up on an unexpected error", () => {
    const thread = Thread.ref("exhausted-start");
    let broken = false;
    return Story.make({
      name: "exhausted-start",
      wrapProjectionStore: (store) => ({
        ...store,
        getRun: (threadId, runId) =>
          broken
            ? Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }))
            : store.getRun(threadId, runId),
      }),
    })(
      Story.when(Thread.create(thread)),
      Story.projection(thread, () => {
        broken = true;
      }),
      Story.when(Thread.send(thread, "Continue")),
      Story.runs(thread, ["starting"]),
      ...[1, 2, 4, 8].map((seconds) => Story.advance(`${seconds} seconds`)),
      Story.runs(thread, ["failed"]),
      Story.projection(thread, ({ providerTurns, turnItems }) => {
        assert.isEmpty(providerTurns);
        assert.equal(
          turnItems.findLast((item) => item.type === "error")?.title,
          "Turn failed to start",
        );
      }),
    );
  });

  it.effect("signs out the provider that holds the conversation, and only for a person", () => {
    const thread = Thread.ref("chat-sign-out");
    const signedOut: Array<ProviderInstanceId> = [];
    const story = Story.make({
      name: "chat-sign-out",
      providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
      providerInstances: {
        getInstance: (instanceId) => Effect.succeed(signOutInstance(instanceId, signedOut)),
      },
    });
    return story(
      Story.runningTurn(thread, "Original request"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(
        Thread.switchProvider(thread, {
          instanceId: ProviderInstanceId.make("claude"),
          model: "claude-test",
        }),
      ),
      Story.when(Thread.send(thread, "/logout", { createdBy: "agent", creationSource: "mcp" })),
      Story.call(story.providers.codex.unloadThread, { threadId: thread }),
      Story.succeed(story.providers.codex.unloadThread),
      Story.when(Thread.send(thread, "/logout", { scheduledTaskId: ScheduledTaskId.make("task") })),
      Story.runs(thread, ["completed", "failed", "failed"]),
      Story.projection(thread, () => assert.isEmpty(signedOut)),
      Story.when(Thread.send(thread, "/logout")),
      Story.runs(thread, ["completed", "failed", "failed", "completed"]),
      Story.projection(thread, ({ turnItems }) => {
        assert.deepEqual(signedOut, [ProviderInstanceId.make("codex")]);
        assert.equal(turnItems.at(-1)?.title, "Provider signed out");
      }),
    );
  });
});
