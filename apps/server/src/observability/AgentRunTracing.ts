import * as Sentry from "@sentry/node";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  orchestrationV2RunWorkStartedAt,
} from "@t3tools/contracts/orchestrationV2";
import { type RunId, type ThreadId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import { SENTRY_RUN_ID_ATTRIBUTE, SENTRY_THREAD_ID_ATTRIBUTE } from "@t3tools/shared/sentry";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type * as Tracer from "effect/Tracer";

import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { providerDimensions } from "../telemetry/ProviderDimensions.ts";

const TOOL_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
]);
// Rolled-back runs already finished once; RunMetrics skips them for the same reason.
const FINISHED: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
const ACTIVE: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "starting",
  "running",
  "waiting",
]);
const MAX_TRACKED_RUNS = 256;
const MAX_TOOL_CALLS_PER_RUN = 1_000;
const REMEMBERED_RUNS = 4_096;

export interface ToolCall {
  readonly name: string;
  readonly startedAt: DateTime.Utc;
  readonly completedAt: DateTime.Utc;
  readonly failed: boolean;
}

export interface FinishedRun {
  readonly run: OrchestrationV2Run;
  readonly toolCalls: ReadonlyArray<ToolCall>;
  /** More tool calls ran than are kept per run. */
  readonly truncated: boolean;
}

/**
 * A tool's name without user data: T3's own MCP tools and plain native tool names are kept,
 * tools from other MCP servers report only that they were MCP tools.
 */
function toolNameOf(item: OrchestrationV2TurnItem): string {
  if (item.type !== "dynamic_tool" || item.toolName === null) return item.type;
  const name = item.toolName;
  if (/^(?:mcp__)?t3-code(?:__|\.)[\w-]{1,64}$/.test(name)) return name;
  if (/^[A-Za-z][\w-]{0,63}$/.test(name) && !name.includes("__")) return name;
  return "mcp_tool";
}

const remember = <K, V>(map: Map<K, V>, key: K, value: V, limit: number) => {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
};

/**
 * Follows committed run and turn-item events: which run each thread is executing, and the tool
 * calls of each run until it finishes. Only timings and tool kinds are kept, never item content.
 */
export function makeRunTracker() {
  const toolCalls = new Map<RunId, Map<TurnItemId, ToolCall>>();
  const activeRuns = new Map<ThreadId, RunId>();
  const finished = new Map<RunId, true>();

  const observe = (event: OrchestrationV2DomainEvent): FinishedRun | undefined => {
    if (event.type === "turn-item.updated") {
      const item = event.payload;
      if (item.runId === null || !TOOL_ITEM_TYPES.has(item.type) || item.completedAt === null) {
        return undefined;
      }
      const calls = toolCalls.get(item.runId) ?? new Map<TurnItemId, ToolCall>();
      if (calls.size < MAX_TOOL_CALLS_PER_RUN || calls.has(item.id)) {
        calls.set(item.id, {
          name: toolNameOf(item),
          startedAt: item.startedAt ?? item.completedAt,
          completedAt: item.completedAt,
          failed: item.status === "failed",
        });
      }
      remember(toolCalls, item.runId, calls, MAX_TRACKED_RUNS);
      return undefined;
    }
    if (event.type !== "run.updated") return undefined;
    const run = event.payload;
    if (ACTIVE.has(run.status)) {
      remember(activeRuns, run.threadId, run.id, REMEMBERED_RUNS);
      return undefined;
    }
    if (activeRuns.get(run.threadId) === run.id) activeRuns.delete(run.threadId);
    if (!FINISHED.has(run.status) || finished.has(run.id)) return undefined;
    remember(finished, run.id, true, REMEMBERED_RUNS);
    const calls = [...(toolCalls.get(run.id)?.values() ?? [])];
    toolCalls.delete(run.id);
    return { run, toolCalls: calls, truncated: calls.length >= MAX_TOOL_CALLS_PER_RUN };
  };

  return { observe, activeRun: (threadId: ThreadId) => activeRuns.get(threadId) };
}

const toNanos = (dateTime: DateTime.Utc) => BigInt(DateTime.toEpochMillis(dateTime)) * 1_000_000n;

const failedExit = (tag: string) => Exit.fail({ _tag: tag });

/**
 * Emits one trace per finished run, after the fact and with the run's real timings: an
 * `invoke_agent` root span with an `execute_tool` child for each tool call. Both carry the T3
 * thread and run ids that the T3 Sentry plugin searches by.
 */
export const emitRunSpans = Effect.fn("AgentRunTracing.emitRunSpans")(function* (
  finished: FinishedRun,
  agent: { readonly name: string; readonly model: string | undefined },
) {
  const tracer = yield* Effect.tracer;
  const { run } = finished;
  const correlation = {
    [SENTRY_THREAD_ID_ATTRIBUTE]: run.threadId,
    [SENTRY_RUN_ID_ATTRIBUTE]: run.id,
    "gen_ai.agent.name": agent.name,
  };
  const start = (
    name: string,
    startedAt: DateTime.Utc,
    parent: Tracer.Span | undefined,
    attributes: Readonly<Record<string, unknown>>,
  ) => {
    const span = tracer.span({
      name,
      parent: Option.fromNullishOr(parent),
      annotations: Context.empty(),
      links: [],
      startTime: toNanos(startedAt),
      kind: "internal",
      root: parent === undefined,
      sampled: true,
    });
    for (const [key, value] of Object.entries({ ...correlation, ...attributes })) {
      span.attribute(key, value);
    }
    return span;
  };

  const startedAt = orchestrationV2RunWorkStartedAt(run);
  const completedAt = run.completedAt ?? (yield* DateTime.now);
  const root = start(`invoke_agent ${agent.name}`, startedAt, undefined, {
    "sentry.op": "gen_ai.invoke_agent",
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.conversation.id": run.threadId,
    ...(agent.model === undefined ? {} : { "gen_ai.request.model": agent.model }),
    "t3.run.outcome": run.status,
    "t3.run.tool_calls": finished.toolCalls.length,
    ...(finished.truncated ? { "t3.run.tool_calls_truncated": true } : {}),
  });
  for (const call of finished.toolCalls) {
    const span = start(`execute_tool ${call.name}`, call.startedAt, root, {
      "sentry.op": "gen_ai.execute_tool",
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": call.name,
    });
    span.end(toNanos(call.completedAt), call.failed ? failedExit("ToolCallFailed") : Exit.void);
  }
  root.end(
    toNanos(completedAt),
    run.status === "failed" ? failedExit("AgentRunFailed") : Exit.void,
  );
});

export class AgentRunTracing extends Context.Service<
  AgentRunTracing,
  {
    /** The run a thread is executing now, so MCP calls it makes can name it. */
    readonly activeRun: (threadId: ThreadId) => RunId | undefined;
  }
>()("t3/observability/AgentRunTracing") {}

/** Traces agent runs into Sentry; without a Sentry client it does nothing. */
export const layer = Layer.effect(
  AgentRunTracing,
  Effect.gen(function* () {
    if (!Sentry.isInitialized()) return AgentRunTracing.of({ activeRun: () => undefined });
    const eventSink = yield* EventSinkV2;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const tracker = makeRunTracker();
    const afterSequence = yield* eventSink.latestSequence();
    // One stream keeps a run's last tool calls ahead of its finishing update.
    yield* eventSink.stream({ afterSequence }).pipe(
      Stream.runForEach((stored) => {
        const finished = tracker.observe(stored.event);
        if (finished === undefined) return Effect.void;
        return providers.getProviders.pipe(
          Effect.flatMap((list) => {
            const dimensions = providerDimensions(list, finished.run.modelSelection);
            return emitRunSpans(finished, { name: dimensions.provider, model: dimensions.model });
          }),
        );
      }),
      Effect.catchCause((cause) => Effect.logWarning("Agent run tracing stopped", { cause })),
      Effect.forkScoped,
    );
    return AgentRunTracing.of({ activeRun: tracker.activeRun });
  }),
);
