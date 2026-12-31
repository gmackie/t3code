import { assert, describe, it } from "@effect/vitest";
import { EventId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { scrubSentrySpan } from "@t3tools/shared/sentry";
import { makeSentryTracer } from "@t3tools/shared/sentryEffect";
import { initSentryTestClient } from "@t3tools/shared/sentryTesting";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";

import { emitRunSpans, makeRunTracker } from "./AgentRunTracing.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const threadId = ThreadId.make("thread:tracing");
const runId = RunId.make("run:tracing");
const base = (type: string) => ({
  id: EventId.make(`event:${type}`),
  threadId,
  occurredAt: at("2026-12-05T10:00:00.000Z"),
});

const runUpdated = (
  run: Pick<OrchestrationV2Run, "status"> & Partial<OrchestrationV2Run>,
): OrchestrationV2DomainEvent => ({
  ...base("run.updated"),
  type: "run.updated",
  payload: {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
    },
    requestedAt: at("2026-12-05T10:00:00.000Z"),
    startedAt: at("2026-12-05T10:00:01.000Z"),
    completedAt: null,
    ...run,
  } as OrchestrationV2Run,
});

const itemUpdated = (
  id: string,
  item: Pick<OrchestrationV2TurnItem, "type" | "status"> & Record<string, unknown>,
): OrchestrationV2DomainEvent => ({
  ...base("turn-item.updated"),
  type: "turn-item.updated",
  payload: {
    id: TurnItemId.make(id),
    threadId,
    runId,
    title: "Ran rm -rf /Users/ada/secret",
    startedAt: at("2026-12-05T10:00:02.000Z"),
    completedAt: at("2026-12-05T10:00:03.000Z"),
    ...item,
  } as OrchestrationV2TurnItem,
});

describe("makeRunTracker", () => {
  it("returns a finished run once, with its tool calls and no item content", () => {
    const tracker = makeRunTracker();
    const events = [
      runUpdated({ status: "running" }),
      itemUpdated("item:command", { type: "command_execution", status: "completed" }),
      itemUpdated("item:t3", {
        type: "dynamic_tool",
        status: "failed",
        toolName: "mcp__t3-code__t3_thread_read",
      }),
      itemUpdated("item:other-mcp", {
        type: "dynamic_tool",
        status: "completed",
        toolName: "mcp__acme-billing__refund",
      }),
      itemUpdated("item:reply", { type: "assistant_message", status: "completed" }),
      itemUpdated("item:running", { type: "file_change", status: "running", completedAt: null }),
    ];
    for (const event of events) assert.isUndefined(tracker.observe(event));
    assert.strictEqual(tracker.activeRun(threadId), runId);

    const finished = tracker.observe(
      runUpdated({ status: "completed", completedAt: at("2026-12-05T10:00:05.000Z") }),
    );
    assert.deepStrictEqual(
      finished?.toolCalls.map(({ name, failed }) => ({ name, failed })),
      [
        { name: "command_execution", failed: false },
        { name: "mcp__t3-code__t3_thread_read", failed: true },
        { name: "mcp_tool", failed: false },
      ],
    );
    assert.notInclude(JSON.stringify(finished?.toolCalls), "secret");
    assert.isUndefined(tracker.activeRun(threadId));
    assert.isUndefined(tracker.observe(runUpdated({ status: "completed" })));
  });
});

describe("emitRunSpans", () => {
  it.effect("emits an invoke_agent trace with execute_tool children tagged for the plugin", () =>
    Effect.gen(function* () {
      const sentry = initSentryTestClient();
      const run = runUpdated({ status: "failed", completedAt: at("2026-12-05T10:00:05.000Z") });
      if (run.type !== "run.updated") return;
      yield* emitRunSpans(
        {
          run: run.payload,
          truncated: false,
          toolCalls: [
            {
              name: "command_execution",
              startedAt: at("2026-12-05T10:00:02.000Z"),
              completedAt: at("2026-12-05T10:00:03.000Z"),
              failed: true,
            },
          ],
        },
        { name: "claudeAgent", model: "claude-opus-5-5" },
      ).pipe(Effect.provideService(Tracer.Tracer, makeSentryTracer()));

      const sent = sentry.spans.map(scrubSentrySpan);
      const agent = sent.find((span) => span.name === "invoke_agent claudeAgent");
      const tool = sent.find((span) => span.name === "execute_tool command_execution");
      assert.isTrue(agent?.is_segment);
      assert.strictEqual(agent?.start_timestamp, 1_796_464_801);
      assert.strictEqual(agent?.end_timestamp, 1_796_464_805);
      assert.strictEqual(agent?.status, "error");
      assert.deepInclude(agent?.attributes, {
        "sentry.op": "gen_ai.invoke_agent",
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": "claudeAgent",
        "gen_ai.request.model": "claude-opus-5-5",
        "gen_ai.conversation.id": threadId,
        t3_thread_id: threadId,
        t3_run_id: runId,
      });
      assert.strictEqual(tool?.parent_span_id, agent?.span_id);
      assert.strictEqual(tool?.status, "error");
      assert.deepInclude(tool?.attributes, {
        "sentry.op": "gen_ai.execute_tool",
        "gen_ai.tool.name": "command_execution",
        t3_thread_id: threadId,
        t3_run_id: runId,
      });
    }),
  );
});
