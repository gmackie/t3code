import * as NodeURL from "node:url";
import { expect, it, vi } from "@effect/vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type GmackoReleaseCallInput } from "@t3tools/contracts/gmackoRelease";
import { type ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import { RelayPortalMachineRequest } from "@t3tools/contracts/relay";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpSchema from "effect/ai/McpSchema";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as RelayCalls from "../relayEnrollment/RelayCalls.ts";
import * as GmackoPortalRelay from "./GmackoPortalRelay.ts";
import * as McpClientPool from "./McpClientPool.ts";
import { expandEnvironmentReferences } from "./mcpEnvironmentReferences.ts";
import * as McpClientInput from "./McpClientInput.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import * as McpPortal from "./McpPortal.ts";

const decodeMachineRequest = Schema.decodeUnknownSync(RelayPortalMachineRequest);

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

const makeRelayLayer = (secrets: Map<string, string>) =>
  GmackoPortalRelay.layer.pipe(
    Layer.provide([
      FetchHttpClient.layer,
      Layer.succeed(ServerSecretStore.ServerSecretStore, {
        get: (name) =>
          Effect.sync(() =>
            Option.map(Option.fromNullishOr(secrets.get(name)), (text) =>
              new TextEncoder().encode(text),
            ),
          ),
        set: (name, value) =>
          Effect.sync(() => {
            secrets.set(name, new TextDecoder().decode(value));
          }),
        create: (name, value) =>
          Effect.sync(() => {
            secrets.set(name, new TextDecoder().decode(value));
          }),
        remove: (name) =>
          Effect.sync(() => {
            secrets.delete(name);
          }),
        getOrCreateRandom: () => Effect.die("unexpected secret generation"),
      }),
      Layer.succeed(ManagedEndpointRuntime.CloudManagedEndpointRuntime, {
        withLinkStateLock: (effect) => effect,
        applyConfig: () => Effect.die("unexpected connector setup"),
        inspectConnector: Effect.succeed(null),
        readinessChanged: Stream.empty,
        recoveryRequests: Stream.empty,
        requestRecovery: () => Effect.void,
        restartConnector: () => Effect.succeed(false),
        tunnelConnected: Stream.empty,
        tunnelWanted: Stream.empty,
      }),
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(scope.environmentId),
      }),
    ]),
  );

it.effect("rechecks the linked account before using a listed Gmacko tool", () => {
  const secrets = new Map<string, string>([
    [RELAY_URL_SECRET, "https://relay.example"],
    [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "machine-secret"],
  ]);
  const requests: Request[] = [];
  const payloads: unknown[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    const body: unknown = await request.json();
    payloads.push(body);
    const { action } = decodeMachineRequest(body);
    return Response.json(
      action === "list"
        ? { version: "grant", tools: [{ name: "portal_call", inputSchema: {} }] }
        : { version: "grant", result: { content: [{ type: "text", text: "ok" }] } },
    );
  };
  return Effect.gen(function* () {
    const relay = yield* GmackoPortalRelay.GmackoPortalRelay;
    expect(yield* relay.list).toBeUndefined();
    expect(requests).toHaveLength(0);
    secrets.set(CLOUD_LINKED_USER_ID, "owner");
    const catalog = yield* relay.list;
    if (!catalog) throw new Error("Expected a linked portal catalog");
    const args = { connection: "issues", tool: "list", arguments: {} };
    const call = catalog.call("portal_call", args);
    expect(yield* call).toEqual({ content: [{ type: "text", text: "ok" }] });
    secrets.delete(CLOUD_LINKED_USER_ID);
    expect(yield* call).toBeUndefined();
    secrets.set(CLOUD_LINKED_USER_ID, "other");
    expect(yield* call).toBeUndefined();
    expect(yield* relay.list).toBeDefined();
    expect(payloads).toEqual([
      { cloudUserId: "owner", action: "list" },
      {
        cloudUserId: "owner",
        action: "call",
        version: "grant",
        name: "portal_call",
        arguments: args,
      },
      { cloudUserId: "other", action: "list" },
    ]);
    for (const request of requests) {
      expect(request.method).toBe("POST");
      expect(request.url).toBe("https://relay.example/v1/environments/env-a/gmacko-portal");
      expect(request.redirect).toBe("error");
      expect(request.headers.get("authorization")).toBe("Bearer machine-secret");
    }
  }).pipe(
    Effect.provide(makeRelayLayer(secrets)),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
  );
});

it.effect(
  "uses only the live linked account and grant for cloud tools without a local server",
  () => {
    const secrets = new Map<string, string>();
    const calls: unknown[] = [];
    let duringList: (() => void) | undefined;
    let allowRelay = true;
    let readOnly = true;
    let grant: string | null = "first";
    let replyVersion: string | undefined;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const payload = decodeMachineRequest(await request.json());
      if (grant === null) return Response.json({ version: null });
      if (payload.action === "list") {
        duringList?.();
        return Response.json({
          version: grant,
          tools: [
            { name: "portal_search_tools", inputSchema: {}, annotations: { readOnlyHint: true } },
            { name: "portal_call", inputSchema: {} },
            { name: "code_mode", inputSchema: {} },
            { name: "portal_connection_update", inputSchema: {} },
          ],
        });
      }
      calls.push(payload);
      return Response.json({
        version: replyVersion ?? grant,
        result: { content: [{ type: "text", text: "ok" }] },
      });
    };
    return Effect.gen(function* () {
      const portal = yield* McpPortal.McpPortal;
      yield* portal.bind(
        scope.thread,
        Effect.sync(() => ({
          cwd: import.meta.dirname,
          servers: [],
          allowRelay,
          readOnly,
          allowBatch: false,
        })),
      );
      const discover = portal.discover(scope);
      const args = { connection: "issues", tool: "list", arguments: {} };
      const call = portal.call(scope, "gmacko.portal_call", args, false);
      expect(yield* discover).toEqual({ tools: [], unavailableServers: [] });
      secrets.set(CLOUD_LINKED_USER_ID, "owner");
      secrets.set(RELAY_URL_SECRET, "https://relay.example");
      secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "machine-secret");
      expect((yield* discover).tools.map((tool) => tool.name)).toEqual([
        "gmacko.portal_search_tools",
      ]);
      expect(yield* Effect.isFailure(call)).toBe(true);
      readOnly = false;
      expect(yield* Effect.isFailure(portal.call(scope, "gmacko.code_mode", {}, false))).toBe(true);
      expect(
        yield* Effect.isFailure(portal.call(scope, "gmacko.portal_connection_update", {}, false)),
      ).toBe(true);
      expect(yield* Effect.isFailure(portal.call(scope, "gmacko.portal_call", args, true))).toBe(
        true,
      );
      const runway = { connection: "runway", tool: "relay_release_status", arguments: {} };
      expect(
        (yield* Effect.flip(portal.call(scope, "gmacko.portal_call", runway, false))).message,
      ).toContain("own connection to the relay's Portal");
      duringList = () => {
        allowRelay = false;
      };
      expect(yield* Effect.isFailure(call)).toBe(true);
      allowRelay = true;
      duringList = () => {
        secrets.set(CLOUD_LINK_REVOKED, "true");
      };
      expect(yield* Effect.isFailure(call)).toBe(true);
      expect(calls).toHaveLength(0);
      secrets.delete(CLOUD_LINK_REVOKED);
      duringList = undefined;
      grant = "second";
      expect((yield* call).content).toEqual([{ type: "text", text: "ok" }]);
      expect(calls).toEqual([
        {
          cloudUserId: "owner",
          action: "call",
          version: "second",
          name: "portal_call",
          arguments: args,
        },
      ]);
      replyVersion = "stale";
      expect((yield* Effect.flip(call)).message).toContain("Check for changes before retrying");
      grant = null;
      expect(yield* discover).toEqual({ tools: [], unavailableServers: [] });
      expect(yield* Effect.isFailure(call)).toBe(true);
      expect(calls).toHaveLength(2);
    }).pipe(
      Effect.provide(
        McpPortal.layer.pipe(
          Layer.provide([
            McpClientPool.layer,
            makeRelayLayer(secrets),
            Layer.succeed(RelayCalls.RelayCalls, {
              run: () => Effect.die("unexpected relay call"),
            }),
          ]),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  },
);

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
    // Another server may have its own connection called runway.
    const runway = portal.call(scope, "reports.summary", { connection: "runway" }, false);
    expect((yield* runway).content).toMatchObject([{ text: "ok" }]);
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
    const execute = portal.call(scope, "gmacko.execute", { code: "return 1" }, false);
    expect(yield* Effect.isFailure(execute)).toBe(true);
    allowBatch = true;
    expect(yield* Effect.isSuccess(batch)).toBe(true);
    expect(yield* Effect.isSuccess(execute)).toBe(true);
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
                { name: "execute", inputSchema: {} },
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

it.effect("sends an agent's relay write only after the person approves it in the app", () => {
  const ran: string[] = [];
  const operationId = `operation:relay-${"1".repeat(64)}:upload:1` as const;
  const release = {
    operationId,
    planDigest: `sha256:${"c".repeat(64)}`,
    mergeSha: "a".repeat(40),
    stage: "staging",
    leg: "upload",
    revision: 1,
    observedAt: 1,
    decision: "none",
    execution: "planned",
    delivery: "pending",
  } as const;
  const run = (input: GmackoReleaseCallInput) =>
    Effect.sync(() => {
      ran.push(input.action);
      return input.action === "prepare"
        ? ({
            kind: "confirm",
            confirmation: {
              id: "one",
              tool: "relay_release_reconcile",
              effect: "write",
              values: [{ name: "operationId", value: operationId }],
              operationId,
              mergeSha: null,
              machineId: "machine",
              target: "gmacko-relay · staging",
              revision: "f".repeat(64),
              expiresAt: 1,
            },
          } as const)
        : ({
            kind: "release",
            release,
            canRequest: false,
            unanswered: false,
            nothingRequested: false,
          } as const);
    });
  const own: ResolvedMcpServer = {
    name: "gmacko",
    transport: { type: "http", url: "https://relay-portal-stg.gmac.io/mcp", headers: [] },
  };
  const pool = Layer.succeed(McpClientPool.McpClientPool, {
    toolsRevision: () => 0,
    listTools: () =>
      Effect.succeed(["portal_call", "portal_describe"].map((name) => ({ name, inputSchema: {} }))),
    callTool: () => Effect.die("an unsigned call reached the Portal"),
    readResource: () => Effect.die("unexpected resource"),
    closeServer: () => Effect.void,
    closeSession: () => Effect.void,
  });
  return Effect.gen(function* () {
    const portal = yield* McpPortal.McpPortal;
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    yield* sessions.showsApprovalRequests(scope.thread.providerInstanceId);
    let readOnly = false;
    yield* portal.bind(
      scope.thread,
      Effect.sync(() => ({
        cwd: import.meta.dirname,
        servers: [own],
        allowRelay: true,
        readOnly,
        allowBatch: true,
      })),
    );
    const call = (
      tool: string,
      options: { state?: string; batch?: boolean; name?: string } = {},
    ) => {
      const request = Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined);
      return portal
        .call(
          scope,
          `gmacko.${options.name ?? "portal_call"}`,
          { connection: "runway", tool, arguments: { operationId } },
          options.batch ?? false,
        )
        .pipe(
          Effect.provideService(McpClientInput.McpClientInput, { request, sessions }),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(
            McpSchema.McpRequestContext,
            McpSchema.McpRequestContext.of({
              clientId: 1,
              protocolVersion: "2026-07-28",
              clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
              ...(options.state === undefined
                ? {}
                : {
                    inputResponses: { "relay-write": { action: "accept" } },
                    requestState: options.state,
                  }),
            }),
          ),
          Effect.exit,
          Effect.map((exit) => ({ ok: exit._tag === "Success", asked: Ref.getUnsafe(request) })),
        );
    };
    expect((yield* call("relay_release_status")).ok).toBe(true);
    expect(ran.splice(0)).toEqual(["read"]);
    const refused = [
      yield* call("relay_release_status", { batch: true }),
      yield* call("relay_release_status", { name: "portal_describe" }),
      yield* call("relay_release_delete"),
    ];
    readOnly = true;
    refused.push(yield* call("relay_release_status"));
    readOnly = false;
    expect(refused.map(({ ok }) => ok)).toEqual([false, false, false, false]);
    expect(ran).toEqual([]);

    // The client says the person accepted, but nobody answered in the app.
    const first = yield* call("relay_release_reconcile");
    const state = first.asked!.requestState!;
    expect(JSON.stringify(first.asked)).toContain(operationId);
    expect((yield* call("relay_release_reconcile", { state })).ok).toBe(false);
    expect(ran.splice(0)).toEqual(["prepare", "prepare"]);

    const second = yield* call("relay_release_reconcile");
    const message = String(second.asked?.inputRequests?.["relay-write"]?.params?.message);
    yield* sessions.answerApprovalRequests(scope.thread.threadId, message, true);
    const approved = yield* call("relay_release_reconcile", { state: second.asked!.requestState! });
    expect(approved.ok).toBe(true);
    expect(ran).toEqual(["prepare", "prepare", "confirm"]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        McpPortal.layer.pipe(Layer.provide([pool, Layer.succeed(RelayCalls.RelayCalls, { run })])),
        McpProviderSessions.layer,
      ),
    ),
  );
});
