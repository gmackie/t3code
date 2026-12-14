import * as NodeURL from "node:url";
import { expect, it, vi } from "@effect/vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ResolvedMcpServer,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ServerSettingsService } from "../serverSettings.ts";
import * as McpClientPool from "./McpClientPool.ts";
import { expandEnvironmentReferences } from "./mcpEnvironmentReferences.ts";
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

it.effect("uses only the live project's hosted credentials and drops them on revocation", () => {
  const name = "reports";
  const url = "https://data.test/mcp";
  const projectId = ProjectId.make("project-a");
  const other = ProjectId.make("project-b");
  const server = {
    name,
    transport: {
      type: "http" as const,
      url,
      headers: [{ name: "Authorization", value: "Bearer ${LOCAL_TOKEN}", sensitive: false }],
    },
  };
  const [expanded] = expandEnvironmentReferences([server], () => "test-token").servers;
  const settings = ServerSettingsService.layerTest({
    gmackoPortalOnly: true,
    gmackoPortalHostedServers: [{ name, url, projectId }],
    projectSettingsOverrides: {
      [projectId]: { mcpServers: { [name]: { enabled: true, transport: server.transport } } },
    },
  });
  return Effect.gen(function* () {
    const portal = yield* McpPortal.McpPortal;
    const pool = yield* McpClientPool.McpClientPool;
    const saved = yield* ServerSettingsService;
    const requests: Request[] = [];
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const mcp = new McpServer({ name, version: "1.0.0" });
      mcp.registerTool("summary", {}, async () => ({ content: [{ type: "text", text: "ok" }] }));
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await mcp.connect(transport as Transport);
      try {
        return await transport.handleRequest(request);
      } finally {
        await mcp.close();
      }
    });
    let active = other;
    yield* portal.bind(
      scope.thread,
      Effect.sync(() => ({
        projectId: active,
        cwd: import.meta.dirname,
        servers: [expanded!],
        readOnly: false,
        allowBatch: true,
      })),
    );
    const call = portal.call(scope, "reports.summary", {}, false);
    expect(yield* Effect.isFailure(call)).toBe(true);
    expect(yield* Effect.isFailure(pool.listTools(expanded!))).toBe(true);
    expect(
      yield* Effect.isFailure(
        pool.listTools(expanded!, { credentialId: "link", cwd: import.meta.dirname }),
      ),
    ).toBe(true);
    expect(requests).toHaveLength(0);
    active = projectId;
    expect((yield* call).content).toMatchObject([{ text: "ok" }]);
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.url).toBe(url);
      expect(request.redirect).toBe("error");
      expect(request.headers.get("authorization")).toBe("Bearer test-token");
    }
    const count = requests.length;
    active = other;
    expect(yield* Effect.isFailure(call)).toBe(true);
    active = projectId;
    yield* saved.updateSettings({ gmackoPortalHostedServers: [] });
    expect(yield* Effect.isFailure(call)).toBe(true);
    expect(requests).toHaveLength(count);
  }).pipe(
    Effect.provide(
      McpPortal.layer.pipe(
        Layer.provideMerge(McpClientPool.layer.pipe(Layer.provideMerge(settings))),
      ),
    ),
  );
});

it.effect("checks current T3 mode and OAuth permissions before authorizing a fleet operation", () =>
  Effect.gen(function* () {
    const portal = yield* McpPortal.McpPortal;
    const name = "gmacko.portal_environment_route";
    const scopes = ["portal:read", "portal:call", "fleet:read"];
    let readOnly = false;
    let allowBatch = false;
    yield* portal.bind(
      scope.thread,
      Effect.sync(() => ({
        cwd: process.cwd(),
        servers: [
          {
            name: "gmacko",
            transport: {
              type: "http" as const,
              url: "https://portal.example.test/mcp",
              headers: [],
              auth: { type: "oauth" as const, scopes: [...scopes] },
            },
          },
        ],
        readOnly,
        allowBatch,
      })),
    );
    const route = (operation: string) =>
      portal.call(scope, name, { id: "mini", operation }, false).pipe(Effect.isSuccess);
    expect(yield* route("read")).toBe(true);
    expect(yield* route("launch")).toBe(false);
    scopes.push("fleet:manage");
    expect(yield* route("launch")).toBe(true);
    const batch = portal.call(scope, "gmacko.code_mode", { code: "return 1" }, false);
    expect(yield* Effect.isFailure(batch)).toBe(true);
    allowBatch = true;
    expect(yield* Effect.isSuccess(batch)).toBe(true);
    readOnly = true;
    expect(yield* route("launch")).toBe(false);
    expect(yield* route("read")).toBe(true);
    scopes.splice(2);
    expect(yield* route("read")).toBe(false);
    expect((yield* portal.discover(scope)).tools).toEqual([]);
  }).pipe(
    Effect.provide(
      McpPortal.layer.pipe(
        Layer.provide(
          Layer.succeed(McpClientPool.McpClientPool, {
            toolsRevision: () => 0,
            listTools: () =>
              Effect.succeed([
                {
                  name: "portal_environment_route",
                  inputSchema: {},
                  annotations: { readOnlyHint: true },
                },
                { name: "code_mode", inputSchema: {} },
              ]),
            callTool: () => Effect.succeed({ content: [] }),
            readResource: () => Effect.die("unexpected read"),
            closeServer: () => Effect.void,
            closeSession: () => Effect.void,
          }),
        ),
      ),
    ),
  ),
);
