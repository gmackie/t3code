// oxlint-disable effecttsgo/node-builtin-import -- The needs-auth test serves a 401 with node:http.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { McpPluginId, McpPluginManifest, McpPluginPanelId } from "@t3tools/contracts/mcpPlugin";
import {
  EventId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { McpAppRequestError } from "@t3tools/contracts/mcpApps";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  makeProviderSession,
  makeProviderThread,
  makeThread,
  makeTurnItem,
  providerThreadUpdatedEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpClientPool from "../mcp/McpClientPool.ts";
import * as McpRemoteAuth from "../mcp/McpRemoteAuth.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as McpPlugins from "../plugins/McpPlugins.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as McpAppModelContext from "./McpAppModelContext.ts";
import * as McpAppRequests from "./McpAppRequests.ts";

const now = DateTime.makeUnsafe(0);
const projectId = ProjectId.make("project-app");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const threadId = ThreadId.make("thread-app");
const itemId = TurnItemId.make("item-app");
const providerThreadId = ProviderThreadId.make("provider-thread-app");
const providerSessionId = ProviderSessionId.make("provider-session-app");
const forkId = ThreadId.make("thread-fork");
const branchThreadId = ThreadId.make("thread-branch");
const unrelatedId = ThreadId.make("thread-unrelated");
const deepForkId = (depth: number) => ThreadId.make(`thread-deep-${depth}`);

const makeAppThread = (id: ThreadId, overrides: Partial<OrchestrationV2AppThread> = {}) =>
  makeThread(id, now, { projectId, title: id, ...overrides });

const appProviderThread = makeProviderThread(threadId, providerThreadId, now, {
  providerSessionId,
  nativeThreadRef: { driver, nativeId: "native-thread-app", strength: "strong" },
});

const app = {
  attachmentId: "thread-app-00000000-0000-0000-0000-000000000000-html",
  server: "weather",
  tool: "get_weather",
  resourceUri: "ui://weather/dashboard",
};

const appItem = makeTurnItem(threadId, itemId, now, {
  type: "dynamic_tool",
  providerThreadId,
  ordinal: 0,
  startedAt: null,
  completedAt: null,
  toolName: "weather.get_weather",
  input: {},
  output: { t3McpApp: app },
});

const makeAdapter = (
  mcpApps?: ProviderAdapter.ProviderAdapterMcpApps,
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (input) => {
    const unsupported = () => Effect.die("unused in McpAppRequests.test");
    const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
      instanceId,
      driver,
      providerSessionId: input.providerSessionId,
      providerSession: makeProviderSession(input.providerSessionId, now, {
        cwd: input.runtimePolicy.cwd ?? process.cwd(),
        model: input.modelSelection.model,
      }),
      events: Stream.never,
      ensureThread: unsupported,
      resumeThread: unsupported,
      startTurn: unsupported,
      steerTurn: unsupported,
      interruptTurn: unsupported,
      respondToRuntimeRequest: unsupported,
      readThreadSnapshot: unsupported,
      rollbackThread: unsupported,
      forkThread: unsupported,
      ...(mcpApps === undefined ? {} : { mcpApps }),
    };
    return Effect.succeed(runtime);
  },
});

/** The real plugin stack: settings, installed plugins and the pool, in a temp state dir. */
const layerPluginStack = (auth = McpRemoteAuth.layer) =>
  McpPlugins.layer.pipe(
    Layer.provideMerge(McpClientPool.layer),
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provideMerge(auth),
    Layer.provideMerge(ServerSettings.layer),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-mcp-app-requests-" })),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const makeLayer = (options?: { readonly mcpApps?: ProviderAdapter.ProviderAdapterMcpApps }) => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest();
  const layerProjection = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerDb),
  );
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "mcp-app-requests" },
    ProviderAdapterRegistry.layerFromAdapters([makeAdapter(options?.mcpApps)]),
    { databaseLayer: layerDb, runEffectWorker: false },
  );
  const layerThreads = ThreadManagementService.layer.pipe(
    Layer.provideMerge(layerCore),
    Layer.provide(
      LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerCore), Layer.provide(layerDb)),
    ),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDb))),
    Layer.provideMerge(layerSettings),
  );
  const layerModelContext = McpAppModelContext.layer.pipe(Layer.provide(layerDb));
  const layerRequests = McpAppRequests.layer.pipe(
    Layer.provide(layerPluginStack()),
    Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
    Layer.provide(Layer.mergeAll(layerCore, layerThreads, layerModelContext)),
  );
  return Layer.mergeAll(
    layerDb,
    layerCore,
    layerProjection,
    layerThreads,
    layerModelContext,
    layerRequests,
  );
};

/** Panels need no provider session, so the thread services stay out of reach. */
const makePanelLayer = (auth?: typeof McpRemoteAuth.layer) =>
  McpAppRequests.layer.pipe(
    Layer.provideMerge(layerPluginStack(auth)),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(McpAppModelContext.McpAppModelContext)({}),
        Layer.mock(Orchestrator.OrchestratorV2)({}),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              id === "project-plugins"
                ? Option.some({ workspaceRoot: "/repo/main" } as never)
                : Option.none(),
            ),
        }),
        Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
          resolve: ({ cwd }) =>
            Effect.succeed({
              driver: {
                listRemotes: () =>
                  Effect.succeed({
                    remotes: [
                      {
                        name: "origin",
                        url: `https://git.example/${cwd.split("/").at(-1)}.git`,
                        pushUrl: Option.none(),
                        isPrimary: true,
                      },
                    ],
                  }),
              },
            } as never),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { branch: "feature/checks", worktreePath: "/repo/worktrees/checks" },
            } as never),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
      ),
    ),
  );

const seedAppThread = Effect.fn("seedAppThread")(function* (
  options: {
    readonly live?: boolean;
    readonly seedLineage?: boolean;
  } = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const putThread = (thread: OrchestrationV2AppThread) =>
    projections.apply(threadCreatedEvent(`event:thread:${thread.id}`, thread));
  yield* putThread(makeAppThread(threadId, { activeProviderThreadId: providerThreadId }));
  yield* projections.apply(providerThreadUpdatedEvent("event:provider-thread", appProviderThread));
  yield* projections.apply(turnItemUpdatedEvent("event:turn-item", appItem));
  if (options.live !== false) {
    yield* providerSessions.open({
      threadId,
      providerSessionId,
      modelSelection,
      runtimePolicy: {
        cwd: process.cwd(),
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    });
  }
  if (options.seedLineage) {
    yield* putThread(
      makeAppThread(forkId, {
        lineage: {
          parentThreadId: threadId,
          relationshipToParent: "fork",
          rootThreadId: threadId,
        },
      }),
    );
    yield* putThread(makeAppThread(unrelatedId));
    for (let depth = 1; depth <= 70; depth += 1) {
      yield* putThread(
        makeAppThread(deepForkId(depth), {
          lineage: {
            parentThreadId: depth === 1 ? threadId : deepForkId(depth - 1),
            relationshipToParent: "fork",
            rootThreadId: threadId,
          },
        }),
      );
    }
  }
});

/** A finished subagent of `threadId` whose provider thread can't be decoded. */
const seedUnreadableSubagent = Effect.fn("seedUnreadableSubagent")(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const childThreadId = ThreadId.make("thread-subagent");
  const childProviderThreadId = ProviderThreadId.make("provider-thread-subagent");
  yield* projections.apply(
    providerThreadUpdatedEvent(
      "seed:provider-thread:subagent",
      makeProviderThread(childThreadId, childProviderThreadId, now),
    ),
  );
  yield* projections.apply({
    id: EventId.make("seed:subagent"),
    type: "subagent.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: NodeId.make("node:subagent"),
      threadId,
      runId: null,
      parentNodeId: NodeId.make("node:parent"),
      origin: "provider_native",
      createdBy: "agent",
      driver,
      providerInstanceId: instanceId,
      providerThreadId: childProviderThreadId,
      childThreadId,
      nativeTaskRef: null,
      prompt: "Child work",
      title: null,
      model: null,
      status: "completed",
      result: "Done",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  });
  yield* sql`UPDATE orchestration_v2_projection_provider_threads
    SET payload_json = '{"pendingBackgroundTasks":[{}]}' WHERE provider_thread_id = ${childProviderThreadId}`;
  // The thread does see it: reading all of its provider threads fails.
  yield* Effect.flip(projections.getThreadRecords(threadId, ["providerThreads"]));
});

const storedTextFor = (targetThreadId: ThreadId, targetItemId: TurnItemId) =>
  Effect.gen(function* () {
    const modelContext = yield* McpAppModelContext.McpAppModelContext;
    const entries = yield* modelContext.forThread(targetThreadId);
    return entries.find((entry) => entry.itemId === targetItemId)?.text;
  });

const reason = <A, R>(effect: Effect.Effect<A, McpAppRequestError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("McpAppRequests", () => {
  const makeMcpApps = () => {
    const calls: Array<{ server: string; tool: string }> = [];
    const mcpApps: ProviderAdapter.ProviderAdapterMcpApps = {
      listTools: () =>
        Effect.succeed([
          { name: "refresh", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
          {
            name: "model_only",
            inputSchema: { type: "object" },
            _meta: { ui: { visibility: ["model"] } },
          },
        ]),
      callTool: (input) =>
        Effect.sync(() => {
          calls.push({ server: input.server, tool: input.tool });
          return { content: [{ type: "text", text: "ok" }] };
        }),
      readResource: () => Effect.succeed({ contents: [] }),
    };
    return { calls, mcpApps };
  };

  it.effect("calls tools on the app's own server and reports their read-only hint", () => {
    const { calls, mcpApps } = makeMcpApps();
    return Effect.gen(function* () {
      yield* seedAppThread();
      const requests = yield* McpAppRequests.McpAppRequests;
      const result = yield* requests.callTool({
        threadId,
        itemId,
        name: "refresh",
        arguments: {},
      });
      assert.deepEqual(result, { content: [{ type: "text", text: "ok" }] });
      assert.deepEqual(calls.at(-1), { server: "weather", tool: "refresh" });
      assert.deepEqual(yield* requests.toolInfo({ threadId, itemId, name: "refresh" }), {
        callable: true,
        readOnly: true,
        tool: {
          name: "refresh",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true },
        },
      });
    }).pipe(Effect.provide(makeLayer({ mcpApps })));
  });

  it.effect("reads only the app's provider thread, not those of the thread's subagents", () => {
    const { mcpApps } = makeMcpApps();
    return Effect.gen(function* () {
      yield* seedAppThread();
      yield* seedUnreadableSubagent();
      const requests = yield* McpAppRequests.McpAppRequests;
      const info = yield* requests.toolInfo({ threadId, itemId, name: "refresh" });
      assert.isTrue(info.callable);
      assert.deepEqual(
        yield* requests.callTool({ threadId, itemId, name: "refresh", arguments: {} }),
        { content: [{ type: "text", text: "ok" }] },
      );
      assert.deepEqual(
        yield* requests.readResource({ threadId, itemId, uri: "ui://weather/dashboard" }),
        { contents: [] },
      );
    }).pipe(Effect.provide(makeLayer({ mcpApps })));
  });

  it.effect("refuses tools hidden from apps or missing from the server", () => {
    const { calls, mcpApps } = makeMcpApps();
    return Effect.gen(function* () {
      yield* seedAppThread();
      const requests = yield* McpAppRequests.McpAppRequests;
      const before = calls.length;
      for (const name of ["model_only", "unknown"]) {
        assert.equal(
          yield* reason(requests.callTool({ threadId, itemId, name, arguments: {} })),
          "tool-not-callable",
        );
      }
      assert.equal(calls.length, before);
    }).pipe(Effect.provide(makeLayer({ mcpApps })));
  });

  it.effect("keeps each app's latest model context, without a live session", () =>
    Effect.gen(function* () {
      yield* seedAppThread({ live: false });
      const requests = yield* McpAppRequests.McpAppRequests;
      const own = { threadId, itemId, conversationThreadId: threadId };
      yield* requests.updateModelContext({
        ...own,
        content: [{ type: "text", text: "  indented value  " }],
      });
      assert.equal(yield* storedTextFor(threadId, itemId), "  indented value  ");
      yield* requests.updateModelContext({
        ...own,
        content: [{ type: "text", text: "Filtered to overdue" }],
        structuredContent: { filter: "overdue" },
      });
      assert.equal(
        yield* storedTextFor(threadId, itemId),
        'Filtered to overdue\n{"filter":"overdue"}',
      );
      assert.equal(
        yield* reason(
          requests.updateModelContext({ ...own, content: [{ type: "image", data: "x" }] }),
        ),
        "unsupported-content",
      );
      assert.equal(
        yield* reason(
          requests.updateModelContext({
            ...own,
            content: [{ type: "text", text: "表".repeat(6000) }],
          }),
        ),
        "request-failed",
      );
      yield* requests.updateModelContext(own);
      assert.isUndefined(yield* storedTextFor(threadId, itemId));
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("stores a fork's model context under the fork, and refuses unrelated threads", () =>
    Effect.gen(function* () {
      yield* seedAppThread({ live: false, seedLineage: true });
      const requests = yield* McpAppRequests.McpAppRequests;
      const content = [{ type: "text", text: "Seen from the fork" }];
      yield* requests.updateModelContext({
        threadId,
        itemId,
        conversationThreadId: forkId,
        content,
      });
      assert.equal(yield* storedTextFor(forkId, itemId), "Seen from the fork");
      assert.isUndefined(yield* storedTextFor(threadId, itemId));
      assert.equal(
        yield* reason(
          requests.updateModelContext({
            threadId,
            itemId,
            conversationThreadId: unrelatedId,
            content,
          }),
        ),
        "not-an-app",
      );
      yield* requests.updateModelContext({
        threadId,
        itemId,
        conversationThreadId: deepForkId(70),
        content,
      });
      assert.equal(yield* storedTextFor(deepForkId(70), itemId), "Seen from the fork");
    }).pipe(Effect.provide(makeLayer())),
  );
});

describe("McpAppRequests plugin panels", () => {
  const projectId = ProjectId.make("project-plugins");
  const otherProjectId = ProjectId.make("project-switched-off");
  const fixtureDir = new URL("../mcp/testing/", import.meta.url).pathname.replace(/\/$/, "");
  const decodeManifest = Schema.decodeUnknownSync(McpPluginManifest);
  const manifest = decodeManifest({
    schemaVersion: 2,
    id: "com.example.fixture",
    displayName: "Fixture",
    version: "1.0.0",
    mcpServer: {
      name: "fixture",
      transport: {
        type: "stdio",
        command: process.execPath,
        args: ["${pluginRoot}/McpClientPool.fixture.mjs"],
        env: [{ name: "FIXTURE_TOKEN", value: "", sensitive: true, title: "Token" }],
      },
    },
    contributes: {
      panels: [
        {
          id: "board",
          title: "Board",
          scope: "project",
          resourceUri: "ui://fixture/panel",
          tool: { name: "whoami" },
        },
      ],
    },
  });
  const pluginId = manifest.id;
  const source = { pluginId, panelId: "board", projectId };

  const installFixture = Effect.gen(function* () {
    const plugins = yield* McpPlugins.McpPlugins;
    yield* plugins.install({
      manifest,
      directory: fixtureDir,
      variables: { FIXTURE_TOKEN: "t0k" },
    });
  });

  const layer = () => makePanelLayer();

  it.effect("opens a panel with no thread and runs its opening tool", () =>
    Effect.gen(function* () {
      yield* installFixture;
      const requests = yield* McpAppRequests.McpAppRequests;
      const opened = yield* requests.openPanel(source);
      assert.equal(opened.status, "ready");
      if (opened.status !== "ready") return;
      assert.match(opened.attachmentId, /^plugin-com-example-fixture-[0-9a-f-]+-html$/);
      assert.equal(opened.server, "fixture");
      const result = opened.toolCall?.result.structuredContent as { readonly token: string };
      assert.equal(result.token, "t0k");

      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const viewPath = `${attachmentsDir}/${opened.attachmentId}.html`;
      assert.include(yield* fileSystem.readFileString(viewPath), "<p>panel</p>");
      const reopened = yield* requests.openPanel(source);
      assert.equal(reopened.status === "ready" && reopened.attachmentId, opened.attachmentId);
    }).pipe(Effect.provide(layer())),
  );

  it.effect("opens the example plugin's panel from its folder with no thread", () =>
    Effect.gen(function* () {
      const plugins = yield* McpPlugins.McpPlugins;
      const requests = yield* McpAppRequests.McpAppRequests;
      const directory = new URL("../../../../examples/plugins/hello", import.meta.url).pathname;
      yield* plugins.installFromDirectory({ directory, variables: { HELLO_NAME: "tests" } });
      const opened = yield* requests.openPanel({
        pluginId: McpPluginId.make("com.t3code.hello"),
        panelId: McpPluginPanelId.make("status"),
        projectId,
      });
      assert.equal(opened.status, "ready");
      const greeting =
        opened.status === "ready"
          ? (
              opened.toolCall?.result.structuredContent as
                | { readonly greeting?: string }
                | undefined
            )?.greeting
          : undefined;
      assert.equal(greeting, "Hello, tests!");
    }).pipe(Effect.provide(layer())),
  );

  it.effect("tells a panel its directory and git remotes, and a thread panel its branch", () =>
    Effect.gen(function* () {
      const requests = yield* McpAppRequests.McpAppRequests;
      assert.deepEqual(yield* requests.panelContext({ projectId }), {
        cwd: "/repo/main",
        git: { remotes: [{ name: "origin", url: "https://git.example/main.git" }] },
      });
      assert.deepEqual(yield* requests.panelContext({ projectId, threadId: branchThreadId }), {
        cwd: "/repo/worktrees/checks",
        git: {
          branch: "feature/checks",
          remotes: [{ name: "origin", url: "https://git.example/checks.git" }],
        },
      });
      assert.deepEqual(
        yield* requests.panelContext({ projectId: ProjectId.make("project-missing") }),
        {},
      );
    }).pipe(Effect.provide(layer())),
  );

  it.effect("gives only T3's own copy of the plugin its T3 callback token", () =>
    Effect.gen(function* () {
      const plugins = yield* McpPlugins.McpPlugins;
      const requests = yield* McpAppRequests.McpAppRequests;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* plugins.install({
        manifest: decodeManifest({ ...manifest, t3Tools: ["t3_thread_read"] }),
        directory: fixtureDir,
      });
      const called = yield* requests.callTool({ ...source, name: "whoami", arguments: {} });
      assert.deepEqual((called.structuredContent as { readonly t3Callback: unknown }).t3Callback, {
        url: "http://127.0.0.1/mcp",
        token: `mcp-test:plugin:${pluginId}`,
      });
      // The Tools entry is what provider sessions get; it never carries the token.
      const entry = (yield* settings.getSettings).mcpServers.fixture;
      assert.isTrue(
        entry?.transport.type === "stdio" &&
          entry.transport.env.every((variable) => !variable.name.startsWith("T3_MCP_")),
      );
    }).pipe(Effect.provide(layer())),
  );

  it.effect("lets a panel call its server's app tools and nothing hidden", () =>
    Effect.gen(function* () {
      yield* installFixture;
      const requests = yield* McpAppRequests.McpAppRequests;
      const called = yield* requests.callTool({ ...source, name: "whoami", arguments: {} });
      assert.equal((called.structuredContent as { readonly token: string }).token, "t0k");
      assert.equal(
        yield* reason(requests.callTool({ ...source, name: "model_only", arguments: {} })),
        "tool-not-callable",
      );
      assert.isFalse((yield* requests.toolInfo({ ...source, name: "model_only" })).callable);
      assert.isTrue((yield* requests.toolInfo({ ...source, name: "whoami" })).callable);
      const resource = yield* requests.readResource({ ...source, uri: "ui://fixture/panel" });
      assert.lengthOf(resource.contents, 1);
    }).pipe(Effect.provide(layer())),
  );

  it.effect("refuses panels of a disabled plugin and of a project that switched it off", () =>
    Effect.gen(function* () {
      yield* installFixture;
      const requests = yield* McpAppRequests.McpAppRequests;
      const plugins = yield* McpPlugins.McpPlugins;
      const settings = yield* ServerSettings.ServerSettingsService;

      yield* settings.updateSettings({ gmackoPortalOnly: true });
      assert.equal(yield* reason(requests.openPanel(source)), "plugin-unavailable");
      assert.isTrue((yield* settings.getSettings).mcpServers.fixture?.enabled);
      yield* settings.updateSettings({ gmackoPortalOnly: false });
      assert.equal((yield* requests.openPanel(source)).status, "ready");

      yield* plugins.setEnabled(pluginId, false);
      assert.equal(yield* reason(requests.openPanel(source)), "plugin-unavailable");
      assert.isFalse((yield* settings.getSettings).mcpServers.fixture?.enabled);
      yield* plugins.setEnabled(pluginId, true);
      assert.equal((yield* requests.openPanel(source)).status, "ready");

      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [otherProjectId]: { mcpServers: { fixture: { enabled: false } } },
        },
      } as never);
      assert.equal(
        yield* reason(requests.openPanel({ ...source, projectId: otherProjectId })),
        "plugin-unavailable",
      );
      assert.equal((yield* requests.openPanel(source)).status, "ready");
    }).pipe(Effect.provide(layer())),
  );

  it.effect("uninstalling removes the Tools entry and stored views", () =>
    Effect.gen(function* () {
      yield* installFixture;
      const requests = yield* McpAppRequests.McpAppRequests;
      const plugins = yield* McpPlugins.McpPlugins;
      const settings = yield* ServerSettings.ServerSettingsService;
      const opened = yield* requests.openPanel(source);
      const entry = (yield* settings.getSettings).mcpServers.fixture;
      assert.deepEqual(entry?.plugin, { id: pluginId, displayName: "Fixture" });
      assert.deepEqual(entry?.transport.type === "stdio" && entry.transport.args, [
        `${fixtureDir}/McpClientPool.fixture.mjs`,
      ]);

      yield* plugins.uninstall(pluginId);
      assert.isUndefined((yield* settings.getSettings).mcpServers.fixture);
      assert.equal(yield* reason(requests.openPanel(source)), "plugin-unavailable");
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      assert.isFalse(
        yield* fileSystem.exists(
          `${attachmentsDir}/${opened.status === "ready" ? opened.attachmentId : ""}.html`,
        ),
      );
    }).pipe(Effect.provide(layer())),
  );

  it.effect("won't take over a Tools entry the user owns", () =>
    Effect.gen(function* () {
      const plugins = yield* McpPlugins.McpPlugins;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        mcpServers: {
          fixture: {
            enabled: true,
            transport: { type: "http", url: "https://example.com/mcp", headers: [] },
          },
        },
      });
      const error = yield* Effect.flip(plugins.install({ manifest, directory: fixtureDir }));
      assert.equal(error.reason, "server-name-taken");
      assert.isUndefined((yield* settings.getSettings).mcpServers.fixture?.plugin);
    }).pipe(Effect.provide(layer())),
  );

  it.live("opens a panel after an issuer outage and an early rejection of its access token", () => {
    let token = { accessToken: "stale", grantId: "panel-grant", clientId: null };
    let available = false;
    const rejected: Array<McpRemoteAuth.McpOAuthCredential | undefined> = [];
    const auth = Layer.mock(McpRemoteAuth.McpRemoteAuth)({
      accessToken: (server) =>
        available
          ? Effect.succeed(token)
          : Effect.fail(
              new McpRemoteAuth.McpTokenRefreshUnavailable({
                server: server.name,
                detail: "Please retry.",
              }),
            ),
      refresh: (_server, rejectedToken) =>
        Effect.sync(() => {
          rejected.push(rejectedToken);
          token = { ...token, accessToken: "current" };
          return token;
        }),
    });
    return Effect.gen(function* () {
      const http = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const http = NodeHttp.createServer((request, response) => {
            if (request.headers.authorization !== "Bearer current") {
              response.writeHead(401).end();
              return;
            }
            if (request.method !== "POST") {
              response.writeHead(405).end();
              return;
            }
            const mcp = new McpServer({ name: "panel", version: "1" });
            mcp.registerResource("panel", "ui://fixture/panel", {}, () => ({
              contents: [
                {
                  uri: "ui://fixture/panel",
                  mimeType: "text/html;profile=mcp-app",
                  text: "<html>Panel</html>",
                },
              ],
            }));
            const transport = new StreamableHTTPServerTransport({});
            response.on("close", () => void transport.close());
            void mcp
              .connect(transport as Transport)
              .then(() => transport.handleRequest(request, response));
          });
          await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
          return http;
        }),
        (http) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                http.close(() => resolve());
                http.closeAllConnections();
              }),
          ),
      );
      const plugins = yield* McpPlugins.McpPlugins;
      const port = (http.address() as NodeNet.AddressInfo).port;
      yield* plugins.install({
        manifest: decodeManifest({
          ...manifest,
          mcpServer: {
            name: "fixture",
            transport: {
              type: "http",
              url: `http://127.0.0.1:${port}/mcp`,
              auth: { type: "oauth", scopes: [] },
            },
          },
          contributes: {
            panels: [
              {
                id: "board",
                title: "Board",
                scope: "project",
                resourceUri: "ui://fixture/panel",
              },
            ],
          },
        }),
      });
      const requests = yield* McpAppRequests.McpAppRequests;
      assert.equal(yield* reason(requests.openPanel(source)), "request-failed");
      available = true;
      assert.equal((yield* requests.openPanel(source)).status, "ready");
      assert.deepEqual(rejected, [
        { accessToken: "stale", grantId: "panel-grant", clientId: null },
      ]);
    }).pipe(Effect.scoped, Effect.provide(makePanelLayer(auth)));
  });

  it.effect("shows a sign-in state when the plugin's server wants one", () =>
    Effect.acquireUseRelease(
      Effect.promise(async () => {
        const http = NodeHttp.createServer((_request, response) => response.writeHead(401).end());
        await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
        return http;
      }),
      (http) =>
        Effect.gen(function* () {
          const plugins = yield* McpPlugins.McpPlugins;
          const requests = yield* McpAppRequests.McpAppRequests;
          const port = (http.address() as NodeNet.AddressInfo).port;
          yield* plugins.install({
            manifest: decodeManifest({
              ...manifest,
              id: "com.example.remote",
              displayName: "Remote",
              mcpServer: {
                name: "remote",
                transport: { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: [] },
              },
            }),
          });
          assert.deepEqual(
            yield* requests.openPanel({
              ...source,
              pluginId: McpPluginId.make("com.example.remote"),
            }),
            { status: "needs-auth", server: "remote" },
          );
          // An OAuth server with no stored sign-in asks for one before any request.
          yield* plugins.install({
            manifest: decodeManifest({
              ...manifest,
              id: "com.example.oauth",
              displayName: "OAuth",
              mcpServer: {
                name: "oauth-remote",
                transport: {
                  type: "http",
                  url: `http://127.0.0.1:${port}/mcp`,
                  headers: [],
                  auth: { type: "oauth", scopes: ["read"] },
                },
              },
            }),
          });
          assert.deepEqual(
            yield* requests.openPanel({
              ...source,
              pluginId: McpPluginId.make("com.example.oauth"),
            }),
            { status: "needs-auth", server: "oauth-remote" },
          );
        }).pipe(Effect.provide(layer())),
      (http) => Effect.promise(() => new Promise<void>((resolve) => http.close(() => resolve()))),
    ),
  );
});
