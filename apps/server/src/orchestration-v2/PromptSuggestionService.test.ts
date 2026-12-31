import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2PromptSuggestion } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ServerSettings } from "@t3tools/contracts/settings";
import { TextGenerationError } from "@t3tools/contracts/git";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  makeMessage,
  makeRun,
  messageUpdatedEvent,
  runEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import type * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as PromptSuggestionService from "./PromptSuggestionService.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const projectId = ProjectId.make("project:prompt-suggestion");
const threadId = ThreadId.make("thread:prompt-suggestion");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;
const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in prompt suggestion tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

type Generate = TextGeneration.TextGeneration["Service"]["generatePromptSuggestion"];

function makeHarness(
  answer: (call: number) => ReturnType<Generate>,
  settings: Partial<ServerSettings> = {},
) {
  const conversations: Array<string> = [];
  const layerDatabase = SqlitePersistence.layerMemory;
  const createdAt = "2026-06-20T00:00:00.000Z";
  const layerProject = Layer.effectDiscard(
    Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
      projects.apply({
        sequence: 0,
        eventId: EventId.make(`created:${projectId}`),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/repo",
          defaultModelSelection: modelSelection,
          scripts: [],
          createdAt,
          updatedAt: createdAt,
        },
      }),
    ).pipe(Effect.orDie),
  ).pipe(Layer.provide(ProjectStore.layer.pipe(Layer.provide(layerDatabase))));
  const layer = Layer.mergeAll(
    ProviderReplayHarness.layerWithRegistry(
      { name: "prompt-suggestion" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        settings: { promptSuggestionsEnabled: true, ...settings },
        textGeneration: {
          generatePromptSuggestion: (input) => {
            conversations.push(input.conversation);
            return answer(conversations.length);
          },
        },
      },
    ),
    layerProject,
  );
  return { layer, conversations };
}

const suggests = (suggestion: string) => () => Effect.succeed({ suggestion });

const createThread = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  yield* threads.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    threadId,
    projectId,
    title: "Thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
});

const recordRun = Effect.fnUntraced(function* (input: {
  readonly ordinal: number;
  readonly by: "user" | "agent";
  readonly text: string;
  readonly reply: string;
  readonly status?: "completed" | "running";
}) {
  const eventSink = yield* EventSink.EventSinkV2;
  const sentAt = yield* DateTime.now;
  yield* TestClock.adjust("1 second");
  const now = yield* DateTime.now;
  const runId = RunId.make(`run:${input.ordinal}`);
  const status = input.status ?? "completed";
  const message = (role: "user" | "assistant", text: string) =>
    messageUpdatedEvent(
      `${runId}:${role}`,
      makeMessage(threadId, MessageId.make(`${runId}:${role}`), role === "user" ? sentAt : now, {
        runId,
        role,
        text,
        createdBy: role === "user" ? input.by : "agent",
        creationSource: role === "user" ? (input.by === "user" ? "web" : "mcp") : "provider",
      }),
    );
  yield* eventSink.write({
    events: [
      message("user", input.text),
      message("assistant", input.reply),
      runEvent(
        `${runId}:created`,
        "run.created",
        makeRun(threadId, runId, now, {
          ordinal: input.ordinal,
          modelSelection,
          userMessageId: MessageId.make(`${runId}:user`),
          status,
          startedAt: now,
          completedAt: status === "completed" ? now : null,
        }),
      ),
    ],
  });
  yield* TestClock.adjust("1 second");
  return runId;
});

const open = Effect.fnUntraced(function* (generate = true) {
  const service = yield* PromptSuggestionService.PromptSuggestionService;
  const received = yield* Queue.unbounded<OrchestrationV2PromptSuggestion>();
  yield* service.subscribe({ threadId, generate }).pipe(
    Stream.filter((suggestion) => suggestion !== null),
    Stream.runForEach((suggestion) => Queue.offer(received, suggestion)),
    Effect.forkScoped({ startImmediately: true }),
  );
  return received;
});

const agentWake = {
  ordinal: 2,
  by: "agent",
  text: "CI finished on PR 12.",
  reply: "PR 12 is green. Merge it?",
} as const;

describe("PromptSuggestionService", () => {
  it.effect(
    "predicts once for an idle thread an agent woke, for every client that opens it",
    () => {
      const { layer, conversations } = makeHarness(suggests("Yes, merge it"));
      return Effect.gen(function* () {
        yield* createThread;
        yield* recordRun({
          ordinal: 1,
          by: "user",
          text: "Fix the login bug",
          reply: "Opened PR 12.",
        });
        const runId = yield* recordRun(agentWake);
        const first = yield* open();
        const second = yield* open();
        yield* TestClock.adjust("20 seconds");

        const expected = { runId, text: "Yes, merge it" };
        assert.deepEqual(yield* Queue.take(first), expected);
        assert.deepEqual(yield* Queue.take(second), expected);
        assert.deepEqual(conversations, [
          [
            "HUMAN:\nFix the login bug",
            "AGENT:\nOpened PR 12.",
            "AUTOMATIC:\nCI finished on PR 12.",
            "AGENT:\nPR 12 is green. Merge it?",
          ].join("\n\n"),
        ]);
      }).pipe(Effect.scoped, Effect.provide(layer));
    },
  );

  it.effect("pays once while agents keep waking an open thread, and again when it reopens", () => {
    const { layer, conversations } = makeHarness((call) =>
      Effect.succeed({ suggestion: `Suggestion ${call}` }),
    );
    return Effect.gen(function* () {
      yield* createThread;
      yield* recordRun({ ...agentWake, ordinal: 1 });
      const received = yield* open();
      yield* TestClock.adjust("20 seconds");
      yield* Queue.take(received);

      const latest = yield* recordRun(agentWake);
      yield* TestClock.adjust("20 seconds");
      assert.lengthOf(conversations, 1);

      const reopened = yield* open();
      assert.equal((yield* Queue.take(reopened))?.text, "Suggestion 1");
      yield* TestClock.adjust("20 seconds");
      assert.deepEqual(yield* Queue.take(reopened), { runId: latest, text: "Suggestion 2" });

      const human = yield* recordRun({
        ordinal: 3,
        by: "user",
        text: "Ship it",
        reply: "Shipped.",
      });
      yield* TestClock.adjust("20 seconds");
      assert.deepEqual(yield* Queue.take(reopened), { runId: human, text: "Suggestion 3" });
      assert.lengthOf(conversations, 3);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("tries again on the next open after a failure", () => {
    const { layer } = makeHarness((call) =>
      call === 1
        ? Effect.fail(
            new TextGenerationError({ operation: "generatePromptSuggestion", detail: "offline" }),
          )
        : Effect.succeed({ suggestion: "Yes, merge it" }),
    );
    return Effect.gen(function* () {
      yield* createThread;
      yield* recordRun(agentWake);
      yield* open();
      yield* TestClock.adjust("20 seconds");
      const reopened = yield* open();
      yield* TestClock.adjust("20 seconds");
      assert.equal((yield* Queue.take(reopened))?.text, "Yes, merge it");
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect.each(["provider suggested", "running", "read-only", "off", "archived"] as const)(
    "never calls the model when %s",
    (reason) => {
      const { layer, conversations } = makeHarness(suggests("Yes, merge it"), {
        promptSuggestionsEnabled: reason !== "off",
      });
      return Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        yield* createThread;
        const runId = yield* recordRun({
          ...agentWake,
          status: reason === "running" ? "running" : "completed",
        });
        if (reason === "archived") {
          yield* threads.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("archive"),
            threadId,
          });
        }
        yield* open(reason !== "read-only");
        if (reason === "provider suggested") {
          yield* TestClock.adjust("5 seconds");
          yield* sessions.offerPromptSuggestion(threadId, { runId, text: "From the provider" });
        }
        yield* TestClock.adjust("1 minute");
        assert.deepEqual(conversations, []);
      }).pipe(Effect.scoped, Effect.provide(layer));
    },
  );
});
