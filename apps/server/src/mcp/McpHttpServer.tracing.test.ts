import { assert, it } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { scrubSentrySpan } from "@t3tools/shared/sentry";
import { makeSentryTracer } from "@t3tools/shared/sentryEffect";
import { initSentryTestClient } from "@t3tools/shared/sentryTesting";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as AgentRunTracing from "../observability/AgentRunTracing.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";

const threadId = ThreadId.make("thread:mcp");
const runId = RunId.make("run:mcp");

const ReadTool = Tool.make("t3_thread_read", {
  parameters: Schema.Struct({ path: Schema.String }),
  success: Schema.String,
});
const Tools = Toolkit.make(ReadTool);

const layerServer = Layer.merge(
  McpHttpServer.toolkitRegistration(
    Tools,
    McpToolAccess.toLayer(Tools, {
      t3_thread_read: McpToolAccess.reads(() => Effect.succeed("contents")),
    }),
  ),
  McpHttpServer.layerRequestTracing,
).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(Layer.succeed(AgentRunTracing.AgentRunTracing, { activeRun: () => runId })),
);

const threadCaller: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "thread:mcp",
  thread: {
    threadId,
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "claude-code", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "claude-code", version: "1" },
  },
  getClient: Effect.die("unused"),
});

it.effect("traces a tool call as an mcp.server root span tagged with its thread and run", () =>
  Effect.gen(function* () {
    const sentry = initSentryTestClient();
    yield* McpServer.McpServer.pipe(
      Effect.flatMap((server) =>
        server.callTool({ name: "t3_thread_read", arguments: { path: "/Users/ada/secret.ts" } }),
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, threadCaller),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
      Effect.provideService(Tracer.Tracer, makeSentryTracer()),
      Effect.provide(layerServer),
    );

    const span = sentry.spans.map(scrubSentrySpan).find((sent) => sent.name.startsWith("tools/"));
    assert.strictEqual(span?.name, "tools/call t3_thread_read");
    assert.isTrue(span?.is_segment);
    assert.deepInclude(span?.attributes, {
      "sentry.op": "mcp.server",
      "mcp.method.name": "tools/call",
      "mcp.tool.name": "t3_thread_read",
      "mcp.transport": "http",
      t3_thread_id: threadId,
      t3_run_id: runId,
    });
    assert.notInclude(JSON.stringify(sentry.spans), "secret.ts");
  }),
);
