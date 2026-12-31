import {
  isDelegatedAppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2PromptSuggestion,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { offerablePromptSuggestion } from "@t3tools/provider-core/server/promptSuggestion";
import { timeoutResponse } from "@t3tools/provider-core/server/textGenerationOperations";
import { limitTitleMessage } from "@t3tools/provider-core/server/threadTitleContext";
import { causeErrorTag } from "@t3tools/shared/observability";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

/** Lets someone flick past a thread without paying for a prediction. */
const OPEN_DELAY_MS = 1_000;
/** A provider sends its own prediction, sometimes ranked, shortly after a turn ends. */
const PROVIDER_GRACE_MS = 12_000;
const GENERATION_TIMEOUT = "45 seconds";
const MAX_REMEMBERED_THREADS = 256;
const MAX_SUGGESTION_LENGTH = 500;

const RECENT_MESSAGES = 60;
const MAX_CONTEXT = 10_000;
const MAX_MESSAGE = 3_000;
const RECENT_HUMAN_MESSAGES = 3;

const BUSY_RUN_STATUSES = ["queued", "preparing", "starting", "running", "waiting"] as const;
const isBusy = (run: OrchestrationV2Run) =>
  BUSY_RUN_STATUSES.some((status) => status === run.status);

const isHumanMessage = (message: OrchestrationV2ConversationMessage) =>
  message.role === "user" &&
  message.createdBy === "user" &&
  message.scheduledTaskId === undefined &&
  message.idleCompaction === undefined;

/** Keeps the latest answer and human messages first: wakes can bury them under agent traffic. */
function formatPromptSuggestionContext(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): string {
  const newestFirst = messages
    .filter((message) => !message.streaming && message.text.trim() !== "")
    .toReversed();
  const prioritized = new Set([
    ...newestFirst.filter((message) => message.role === "assistant").slice(0, 1),
    ...newestFirst.filter(isHumanMessage).slice(0, RECENT_HUMAN_MESSAGES),
    ...newestFirst,
  ]);
  const sections = new Map<OrchestrationV2ConversationMessage, string>();
  let remaining = MAX_CONTEXT;
  for (const message of prioritized) {
    const label =
      message.role === "assistant" ? "AGENT" : isHumanMessage(message) ? "HUMAN" : "AUTOMATIC";
    const text = limitTitleMessage(
      message.text.trim(),
      Math.min(MAX_MESSAGE, remaining - label.length - 4),
    );
    if (text === "") break;
    const section = `${label}:\n${text}`;
    sections.set(message, section);
    remaining -= section.length + 2;
  }
  return messages.flatMap((message) => sections.get(message) ?? []).join("\n\n");
}

export class PromptSuggestionService extends Context.Service<
  PromptSuggestionService,
  {
    /**
     * The open thread's predicted next prompt, then each replacement. With `generate`, predicts one
     * when the thread is idle and its provider sent none. Each subscription pays for one prediction,
     * and for another after each turn a person starts, so a thread left open while agents wake it
     * does not call the model every time.
     */
    readonly subscribe: (input: {
      readonly threadId: ThreadId;
      readonly generate: boolean;
    }) => Stream.Stream<OrchestrationV2PromptSuggestion>;
  }
>()("t3/orchestration-v2/PromptSuggestionService") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  // Outlives the subscription, so leaving a thread does not waste a prediction already paid for.
  const generations = yield* FiberMap.make<ThreadId>();
  // The last run each thread asked about, including runs with no clear next step.
  const attempted = new Map<ThreadId, RunId>();

  const enabled = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.promptSuggestionsEnabled),
  );

  /** The thread's latest run when it is completed and nothing newer is queued or running. */
  const idleRun = Effect.fn("PromptSuggestionService.idleRun")(function* (threadId: ThreadId) {
    const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
      runStatuses: BUSY_RUN_STATUSES,
      includeLatestExecutedRun: true,
    });
    if (thread.archivedAt !== null || thread.deletedAt !== null || isDelegatedAppThread(thread)) {
      return null;
    }
    const latest = latestExecutedRun(runs);
    return latest?.status === "completed" && !runs.some(isBusy) ? latest : null;
  });

  const hasSuggestion = (threadId: ThreadId, runId: RunId) =>
    sessions.subscribePromptSuggestion(threadId).pipe(
      Stream.runHead,
      Effect.map((head) => Option.getOrNull(head)?.runId === runId),
    );

  const startedByPerson = Effect.fn("PromptSuggestionService.startedByPerson")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ) {
    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
      messageIds: [run.userMessageId],
    });
    return messages.some(isHumanMessage);
  });

  const generate = Effect.fn("PromptSuggestionService.generate")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const { thread, runs, messages } = yield* threads.getThreadRecords(
      threadId,
      ["runs", "messages"],
      {
        runStatuses: ["rolled_back"],
        messageRoles: ["user", "assistant"],
        recentMessageLimit: RECENT_MESSAGES,
      },
    );
    const rolledBack = new Set(runs.map((run) => run.id));
    const visible = messages.filter(
      (message) => message.runId === null || !rolledBack.has(message.runId),
    );
    const lastUserMessage = visible.findLast((message) => message.role === "user");
    const project = yield* projects.get(thread.projectId);
    if (lastUserMessage === undefined || Option.isNone(project)) return;
    const { settings } = resolveProjectSettings(
      yield* serverSettings.getSettings,
      thread.projectId,
    );
    // Storage cleanup removes worktrees but keeps the path; CLIs cannot spawn in a missing cwd.
    const worktreeExists =
      thread.worktreePath !== null &&
      (yield* fileSystem.exists(thread.worktreePath).pipe(Effect.orElseSucceed(() => false)));
    const { suggestion } = yield* textGeneration
      .generatePromptSuggestion({
        cwd:
          worktreeExists && thread.worktreePath !== null
            ? thread.worktreePath
            : project.value.workspaceRoot,
        conversation: formatPromptSuggestionContext(visible),
        modelSelection: settings.textGenerationModelSelection,
        projectId: thread.projectId,
      })
      .pipe(
        timeoutResponse({
          operation: "generatePromptSuggestion",
          responseTimeout: GENERATION_TIMEOUT,
        }),
      );
    const text = offerablePromptSuggestion(
      {
        appThread: thread,
        message: { ...lastUserMessage, messageId: lastUserMessage.id },
      },
      suggestion,
    );
    if (text === null || text.length > MAX_SUGGESTION_LENGTH) return;
    // The thread can move on, or the setting turn off, while the model answers.
    if (!(yield* enabled) || (yield* idleRun(threadId))?.id !== runId) return;
    yield* sessions.offerPromptSuggestion(threadId, { runId, text });
  });

  /** Returns false when this run's prediction was already asked for. */
  const generateOnce = Effect.fn("PromptSuggestionService.generateOnce")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    if (attempted.get(threadId) === runId) return false;
    attempted.delete(threadId);
    attempted.set(threadId, runId);
    for (const oldest of attempted.keys()) {
      if (attempted.size <= MAX_REMEMBERED_THREADS) break;
      attempted.delete(oldest);
    }
    yield* FiberMap.run(
      generations,
      threadId,
      generate(threadId, runId).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
          // The next open tries again.
          if (attempted.get(threadId) === runId) attempted.delete(threadId);
          // Provider errors can carry response text, so only the tag is logged.
          return Effect.logDebug("orchestration-v2.prompt-suggestion-generation-failed", {
            threadId,
            error: causeErrorTag(cause),
          });
        }),
      ),
    );
    return true;
  });

  const predictions = (threadId: ThreadId) =>
    Stream.suspend(() => {
      let allowed = true;
      const predictWhenIdle = Effect.gen(function* () {
        yield* Effect.sleep(OPEN_DELAY_MS);
        if (!(yield* enabled)) return;
        const run = yield* idleRun(threadId);
        if (run === null || run.completedAt === null) return;
        const settledFor =
          (yield* Clock.currentTimeMillis) - DateTime.toEpochMillis(run.completedAt);
        if (settledFor < PROVIDER_GRACE_MS) yield* Effect.sleep(PROVIDER_GRACE_MS - settledFor);
        if (yield* hasSuggestion(threadId, run.id)) return;
        if (!allowed && !(yield* startedByPerson(threadId, run))) return;
        if (yield* generateOnce(threadId, run.id)) allowed = false;
      }).pipe(
        Effect.catch((error) =>
          Effect.logDebug("orchestration-v2.prompt-suggestion-skipped", {
            threadId,
            error: error._tag,
          }),
        ),
      );
      return threads.streamReactorEvents("lifecycle").pipe(
        Stream.filter(
          (event) =>
            event.threadId === threadId &&
            (event.type === "run.created" || event.type === "run.updated"),
        ),
        Stream.map(() => undefined),
        Stream.catch(() => Stream.empty),
        Stream.merge(Stream.succeed(undefined)),
        // Each run change restarts the wait, so a thread that keeps waking is not predicted for.
        Stream.switchMap(() => Stream.fromEffect(predictWhenIdle)),
        Stream.flatMap(() => Stream.empty),
      );
    });

  return PromptSuggestionService.of({
    subscribe: ({ threadId, generate: mayGenerate }) => {
      const stored = sessions.subscribePromptSuggestion(threadId);
      return mayGenerate ? Stream.merge(stored, predictions(threadId)) : stored;
    },
  });
});

export const layer = Layer.effect(PromptSuggestionService, make);
