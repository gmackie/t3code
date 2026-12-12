import * as NodeURL from "node:url";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ResolvedMcpServer,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpClientPool from "./McpClientPool.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import * as McpPortal from "./McpPortal.ts";

const scope: McpThreadInvocationScope = {
  thread: {
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: "session-a",
    threadId: ThreadId.make("thread-a"),
  },
  environmentId: EnvironmentId.make("env-a"),
  requestNamespace: "session-a",
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
  client: undefined,
};

it.live("isolates identical tool names and refuses revoked, stale and disabled calls", () =>
  Effect.gen(function* () {
    const portal = yield* McpPortal.McpPortal;
    const servers: ResolvedMcpServer[] = ["one", "two"].map((name) => ({
      name,
      transport: {
        type: "stdio",
        command: process.execPath,
        args: [
          NodeURL.fileURLToPath(new URL("./testing/McpClientPool.fixture.mjs", import.meta.url)),
        ],
        env: [{ name: "FIXTURE_TOKEN", value: name, sensitive: true }],
      },
    }));
    let enabled = true;
    yield* portal.bind(
      scope.thread,
      Effect.sync(() => ({
        cwd: process.cwd(),
        servers: enabled ? servers : [],
        allowBatch: true,
        readOnly: false,
      })),
    );
    const { tools } = yield* portal.discover(scope);
    expect(tools.filter((tool) => tool.name.endsWith(".whoami")).map((tool) => tool.name)).toEqual([
      "one.whoami",
      "two.whoami",
    ]);
    const result = yield* portal.call(scope, "two.whoami", {}, true);
    expect(result.structuredContent).toMatchObject({ token: "two" });
    expect(
      yield* portal
        .call(
          { ...scope, thread: { ...scope.thread, providerSessionId: "other" } },
          "two.whoami",
          {},
          false,
        )
        .pipe(Effect.isFailure),
    ).toBe(true);
    enabled = false;
    expect(yield* portal.call(scope, "two.whoami", {}, true).pipe(Effect.isFailure)).toBe(true);
    enabled = true;
    yield* portal.revokeCredential(scope.thread.providerSessionId);
    expect((yield* portal.discover(scope)).tools).toEqual([]);
    expect(yield* portal.call(scope, "one.whoami", {}, false).pipe(Effect.isFailure)).toBe(true);
  }).pipe(Effect.provide(McpPortal.layer.pipe(Layer.provide(McpClientPool.layer)))),
);

it.live("keeps app-only tools private and respects supervision and targeted sign-in", () =>
  Effect.gen(function* () {
    const portal = yield* McpPortal.McpPortal;
    const servers: ResolvedMcpServer[] = [
      {
        name: "docs",
        transport: {
          type: "stdio",
          command: process.execPath,
          args: [
            NodeURL.fileURLToPath(new URL("./testing/McpClientPool.fixture.mjs", import.meta.url)),
          ],
          env: [{ name: "FIXTURE_PANEL", value: "1", sensitive: false }],
        },
      },
      {
        name: "locked",
        transport: {
          type: "http",
          url: "https://example.test/mcp",
          headers: [],
          auth: { type: "oauth", scopes: [] },
        },
      },
    ];
    const prompted: string[] = [];
    let plan = true;
    yield* portal.bind(
      scope.thread,
      Effect.sync(() => ({
        cwd: process.cwd(),
        servers,
        readOnly: plan,
        allowBatch: false,
        requestSignIn: (name: string) =>
          Effect.sync(() => {
            prompted.push(name);
          }),
      })),
    );
    const catalog = yield* portal.discover(scope, "search");
    expect(catalog.tools.map((tool) => tool.name)).toEqual(["docs.model_only"]);
    expect(catalog.unavailableServers).toEqual(["locked (sign in required)"]);
    expect(prompted).toEqual([]);
    expect((yield* portal.discover(scope, "locked.info")).tools).toEqual([]);
    expect(prompted).toEqual(["locked"]);
    expect(yield* portal.call(scope, "docs.whoami", {}, false).pipe(Effect.isFailure)).toBe(true);
    plan = false;
    expect(yield* portal.call(scope, "docs.panel", {}, false).pipe(Effect.isFailure)).toBe(true);
    expect(yield* portal.call(scope, "docs.whoami", {}, true).pipe(Effect.isFailure)).toBe(true);
    expect(yield* portal.call(scope, "docs.model_only", {}, true).pipe(Effect.isFailure)).toBe(
      true,
    );
    expect((yield* portal.call(scope, "docs.whoami", {}, false)).content).toMatchObject([
      { text: "ok" },
    ]);
  }).pipe(Effect.provide(McpPortal.layer.pipe(Layer.provide(McpClientPool.layer)))),
);
