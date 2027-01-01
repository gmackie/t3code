import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  SecretRef,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { type ServerSelfUpdateInput } from "@t3tools/contracts/server";
import { type ServerSettings, type ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as McpSchema from "effect/ai/McpSchema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as NpmRelease from "../../../cloud/npmRelease.ts";
import * as SelfUpdate from "../../../cloud/selfUpdate.ts";
import * as InstanceOperations from "../../../environment/InstanceOperations.ts";
import * as LinkedMcp from "../../../environment/LinkedMcp.ts";
import * as GmackoChangelog from "../../../gmackoChangelog/GmackoChangelog.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../../resourceTelemetry/NativeTelemetryClient.ts";
import * as WindowsFixedDrives from "../../../resourceTelemetry/windowsFixedDrives.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as GmackoPortalAdmin from "../../GmackoPortalAdmin.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");
const runId = RunId.make("run:preferences");

const seedState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:preferences"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Preferences",
        workspaceRoot: "/workspace/preferences",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const shell = { ...liveThreadShell(threadId), projectId };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:preferences"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:preferences"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make("msg:preferences:1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: DateTime.makeUnsafe(0),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ];
    yield* eventSink.write({ events });
  }),
);

const layerEnvironment = (
  overrides: {
    readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
    readonly settings?: Partial<ServerSettings>;
    readonly getThreadShell?: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"];
    readonly updateSettings?: Settings.ServerSettingsService["Service"]["updateSettings"];
    readonly updateProjectMcpServer?: Settings.ServerSettingsService["Service"]["updateProjectMcpServer"];
    readonly runtime?: NodeJS.ProcessEnv;
    readonly run?: ProcessRunner.ProcessRunner["Service"]["run"];
    readonly update?: SelfUpdate.ServerSelfUpdate["Service"]["update"];
    readonly client?: McpInvocationContext.McpClientCaller;
    readonly credentialActive?: Effect.Effect<boolean>;
    readonly availableVersion?: string;
    readonly desktop?: boolean;
    readonly portal?: GmackoPortalAdmin.GmackoPortalAdmin["Service"]["tools"];
    readonly host?: Layer.Layer<never>;
    readonly peerCall?: PeerForwarding.PeerForwarding["Service"]["call"];
  } = {},
) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-environment-",
    name: "mcp-environment",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      capabilities: {
        repositoryIdentity: false,
        serverSelfUpdate: overrides.desktop ? "desktop-managed" : "boot-service",
        serverUpdateStaging: !overrides.desktop,
        desktopAppUpdate: overrides.desktop === true,
      },
    },
    ...(overrides.settings === undefined ? {} : { settings: overrides.settings }),
  });
  const layerSupport = Layer.mergeAll(
    Layer.effect(
      ThreadManagement.ThreadManagementService,
      Effect.map(ThreadManagement.ThreadManagementService, (real) =>
        ThreadManagement.ThreadManagementService.of({
          ...real,
          ...(overrides.getThreadShell === undefined
            ? {}
            : { getThreadShell: overrides.getThreadShell }),
        }),
      ),
    ),
    Layer.effect(
      Settings.ServerSettingsService,
      Effect.map(Settings.ServerSettingsService, (real) =>
        Settings.ServerSettingsService.of({
          ...real,
          ...(overrides.updateSettings === undefined
            ? {}
            : { updateSettings: overrides.updateSettings }),
          ...(overrides.updateProjectMcpServer === undefined
            ? {}
            : { updateProjectMcpServer: overrides.updateProjectMcpServer }),
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(seedState.pipe(Layer.provideMerge(layerBase))));
  const layerSecrets =
    overrides.consumeSecret === undefined
      ? layerSupport
      : Layer.effect(
          SecretRequests.SecretRequests,
          Effect.map(SecretRequests.SecretRequests, (real) =>
            SecretRequests.SecretRequests.of({
              ...real,
              consume: overrides.consumeSecret!,
            }),
          ),
        ).pipe(Layer.provideMerge(layerSupport));
  const layerSignIn = Layer.merge(
    layerSecrets,
    Layer.fresh(McpSignIn.layer).pipe(
      Layer.provide(McpSignInNotices.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(layerSecrets),
    ),
  );

  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerSignIn,
        Layer.mock(GmackoPortalAdmin.GmackoPortalAdmin)(
          overrides.portal ? { tools: overrides.portal } : {},
        ),
        Layer.mock(LinkedMcp.LinkedMcp)({}),
        InstanceOperations.layer.pipe(
          Layer.provide(
            Layer.mock(ProcessRunner.ProcessRunner)(overrides.run ? { run: overrides.run } : {}),
          ),
          Layer.provide(
            Layer.mock(SelfUpdate.ServerSelfUpdate)(
              overrides.update ? { update: overrides.update } : {},
            ),
          ),
          Layer.provide(Layer.mock(GmackoChangelog.GmackoChangelog)({})),
          Layer.provide(
            Layer.mock(NpmRelease.NpmRelease)({
              get: () => Effect.succeed({ version: overrides.availableVersion ?? "1.1.0" }),
            }),
          ),
          Layer.provide(Layer.succeed(HostProcess.Environment, overrides.runtime ?? {})),
        ),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:preferences",
          thread: overrides.client
            ? undefined
            : {
                threadId,
                providerSessionId: "provider:preferences",
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
          client: overrides.client,
          ...(overrides.credentialActive ? { credentialActive: overrides.credentialActive } : {}),
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        HostResources.layer.pipe(
          Layer.provide(NativeTelemetryClient.layerTest()),
          Layer.provide(overrides.host ?? Layer.empty),
          Layer.provide(layerSignIn),
        ),
        overrides.peerCall === undefined
          ? Layer.empty
          : Layer.effect(
              PeerForwarding.PeerForwarding,
              Effect.map(PeerForwarding.PeerForwarding, (real) =>
                PeerForwarding.PeerForwarding.of({ ...real, call: overrides.peerCall! }),
              ),
            ).pipe(Layer.provide(layerSignIn)),
      ),
    ),
  );
};

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
          oauth: { clientId: "lin-client", clientSecret: { secretRef: clientRef } },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(result.at(-1)?.result).toEqual({
      portalOnly: false,
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
          oauth: { clientId: "lin-client", clientSecret: { stored: true } },
        },
      },
    });
    const saved = yield* settings.getSettings;
    expect(saved.mcpServers).toEqual({
      linear: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [
            { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
            { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
          ],
          oauth: {
            clientId: "lin-client",
            clientSecret: { value: "client-secret", sensitive: true },
          },
        },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        consumeSecret: (input) =>
          input.ref === ref
            ? Effect.succeed("lin-secret")
            : input.ref === clientRef
              ? Effect.succeed("client-secret")
              : Effect.die("unexpected secretRef"),
      }),
    ),
  );
});

it.effect(
  "preserves explicit OAuth grants through the instance MCP and rejects ambiguous credentials",
  () =>
    Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const url = "https://portal.example.test/mcp";
      const auth = {
        type: "oauth" as const,
        clientId: "t3",
        scopes: ["portal:read", "portal:call"],
      };
      const save = (server: {
        url?: string;
        command?: string;
        auth: typeof auth;
        oauth?: { clientId: string };
        headers?: Record<string, string>;
      }) =>
        toolkit.handle("t3_mcp_server_update", { name: "gmacko", server }).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((events) => events.at(-1)?.result),
        );
      expect(yield* save({ url, auth })).toMatchObject({ servers: { gmacko: { url, auth } } });
      for (const server of [
        { command: "mcp", auth },
        { url, auth, oauth: { clientId: "another" } },
        { url, auth, headers: { authorization: "Bearer other" } },
      ]) {
        expect(yield* save(server)).toMatchObject({ code: "invalid_request" });
      }
    }).pipe(
      Effect.provide(
        layerEnvironment({
          getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
          updateSettings: (patch) =>
            Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: { gmacko: patch.mcpServers!.gmacko! },
            }),
        }),
      ),
    ),
);

it.effect("switches portal-only mode without rewriting saved servers or project settings", () => {
  const reports = { name: "reports", url: "https://analytics.example.test/mcp", projectId };
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    projectSettingsOverrides: {
      [projectId]: {
        mcpServers: {
          reports: {
            enabled: true,
            transport: {
              type: "http" as const,
              url: reports.url,
              headers: [{ name: "Authorization", value: "${REPORTS_TOKEN}", sensitive: false }],
            },
          },
        },
      },
    },
    mcpServers: {
      gmacko: {
        enabled: true,
        transport: {
          type: "http" as const,
          url: "https://portal.example.test/mcp",
          headers: [],
          auth: { type: "oauth" as const, scopes: ["portal:read", "portal:call"] },
        },
      },
      docs: {
        enabled: true,
        transport: { type: "stdio" as const, command: "docs", args: [], env: [] },
      },
    },
  };
  const writes: ServerSettingsPatch[] = [];
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const selected = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "gmacko",
        server: { portalOnly: true, machineServers: ["docs"], hostedServers: [reports] },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(selected.at(-1)?.result).toMatchObject({
      portalOnly: true,
      machineServers: ["docs"],
      hostedServers: [reports],
    });
    for (const portalOnly of [true, false]) {
      const result = yield* toolkit
        .handle("t3_mcp_server_update", { name: "gmacko", server: { portalOnly } })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(result.at(-1)?.result).toMatchObject({
        portalOnly,
        servers: { docs: { enabled: true, command: "docs" } },
      });
    }
    for (const args of [
      { name: "docs", server: { portalOnly: true } },
      { name: "gmacko", projectId, server: { portalOnly: true } },
      { name: "gmacko", server: { portalOnly: true, enabled: false } },
      { name: "gmacko", server: { hostedServers: [reports] } },
      { name: "gmacko", server: { portalOnly: false, hostedServers: [reports] } },
      {
        name: "gmacko",
        server: {
          portalOnly: true,
          hostedServers: [{ ...reports, url: "https://other.example.test/mcp" }],
        },
      },
      {
        name: "gmacko",
        server: { portalOnly: true, hostedServers: [{ name: reports.name, url: reports.url }] },
      },
      { name: "gmacko", server: { machineServers: ["docs"] } },
      { name: "gmacko", server: { portalOnly: false, machineServers: ["docs"] } },
      { name: "gmacko", server: { portalOnly: true, machineServers: ["unknown"] } },
      { name: "gmacko", server: { portalOnly: true, machineServers: ["gmacko"] } },
    ]) {
      const invalid = yield* toolkit
        .handle("t3_mcp_server_update", args)
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(invalid.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    }
    expect(writes).toEqual([
      {
        gmackoPortalOnly: true,
        gmackoPortalMachineServers: ["docs"],
        gmackoPortalHostedServers: [reports],
      },
      { gmackoPortalOnly: true, gmackoPortalMachineServers: [], gmackoPortalHostedServers: [] },
      { gmackoPortalOnly: false, gmackoPortalMachineServers: [], gmackoPortalHostedServers: [] },
    ]);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
        settings,
        updateSettings: (patch) =>
          Effect.sync(() => {
            writes.push(patch);
            return {
              ...settings,
              gmackoPortalOnly: patch.gmackoPortalOnly ?? false,
              gmackoPortalMachineServers: patch.gmackoPortalMachineServers ?? [],
              gmackoPortalHostedServers: patch.gmackoPortalHostedServers ?? [],
            };
          }),
      }),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () => {
  const existing = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect((yield* settings.getSettings).mcpServers.linear).toEqual(existing);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: { linear: existing },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    const saved = yield* settings.getSettings;
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers).toEqual({
      linear,
      docs: { enabled: false },
    });
    expect(result.at(-1)?.result).toEqual({
      portalOnly: false,
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true } },
        },
        docs: { enabled: false },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: {
            docs: {
              enabled: true,
              transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
            },
          },
          projectSettingsOverrides: {
            [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
          },
        },
      }),
    ),
  );
});

it.effect(
  "t3_mcp_server_update switches a server without losing its credentials or project overrides",
  () => {
    const linear = {
      enabled: true,
      transport: {
        type: "http" as const,
        url: "https://mcp.linear.app/mcp",
        headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
      },
    };
    let saved: unknown;
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      for (const enabled of [false, true]) {
        const toggled = yield* toolkit
          .handle("t3_mcp_server_update", { name: "linear", server: { enabled } })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(toggled.at(-1)?.result).toMatchObject({
          servers: { linear: { enabled, headers: { Authorization: { stored: true } } } },
        });
        expect(saved).toEqual({ mcpServers: { linear: { ...linear, enabled } } });
      }
      for (const server of [{}, { enabled: false, env: {} }]) {
        const invalid = yield* toolkit
          .handle("t3_mcp_server_update", { name: "linear", server })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(invalid.at(-1)?.result).toMatchObject({ code: "invalid_request" });
      }
      const missing = yield* toolkit
        .handle("t3_mcp_server_update", { name: "missing", server: { enabled: false } })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(missing.at(-1)?.result).toMatchObject({ code: "invalid_request" });
      yield* toolkit
        .handle("t3_mcp_server_update", { projectId, name: "linear", server: { enabled: false } })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(saved).toEqual([projectId, "linear", { ...linear, enabled: false }]);
      const result = yield* toolkit
        .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
        .pipe(Stream.unwrap, Stream.runCollect);

      expect(saved).toEqual([projectId, "docs", { enabled: false }]);
      expect(result.at(-1)?.result).toEqual({
        portalOnly: false,
        servers: {
          linear: {
            enabled: true,
            url: "https://mcp.linear.app/mcp",
            headers: { Authorization: { stored: true } },
          },
          docs: { enabled: false },
        },
      });
    }).pipe(
      Effect.provide(
        layerEnvironment({
          getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            mcpServers: {
              linear,
              docs: {
                enabled: true,
                transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
              },
            },
            projectSettingsOverrides: {
              [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
            },
          },
          updateSettings: (patch) =>
            Effect.sync(() => {
              saved = patch;
              return {
                ...DEFAULT_SERVER_SETTINGS,
                mcpServers: { linear: patch.mcpServers!.linear! },
              };
            }),
          updateProjectMcpServer: (id, name, server) =>
            Effect.sync(() => {
              saved = [id, name, server];
              return {
                ...DEFAULT_SERVER_SETTINGS,
                projectSettingsOverrides: {
                  [id]: { mcpServers: { linear, [name]: server! } },
                },
              };
            }),
        }),
      ),
    );
  },
);

describe("portal tools", () => {
  const off = { connection: "cloudflare", tool: "whoami", enabled: false };
  const on = { connection: "cloudflare", tool: "execute", enabled: true };
  const connectionOn = { connection: "cloudflare", enabled: true };
  const question =
    "Turn on cloudflare/execute (write) in the shared Gmacko Portal? Every client on the account can call it when Gatekeeper allows.";
  const makePortal = () => {
    const paused = new Set(["execute"]);
    let enabled = true;
    const changes: Array<{ id: string; tool: string; enabled: boolean }> = [];
    const connectionChanges: Array<{ id: string; enabled: boolean }> = [];
    const state = () => ({
      canManageTools: true,
      connections: [
        {
          id: "cloudflare",
          label: "Cloudflare",
          enabled,
          tools: ["whoami", "execute"],
          pausedTools: [...paused],
          effects: { whoami: "read", execute: "write" } as const,
        },
      ],
    });
    const tools = Effect.sync((): GmackoPortalAdmin.PortalTools => ({
      ...state(),
      shared: true,
      setTool: (change) =>
        Effect.sync(() => {
          changes.push(change);
          if (change.enabled) paused.delete(change.tool);
          else paused.add(change.tool);
          return state();
        }),
      setConnection: (change) =>
        Effect.sync(() => {
          connectionChanges.push(change);
          enabled = change.enabled;
          return state();
        }),
    }));
    return { tools, changes, connectionChanges };
  };
  const call = (
    args: typeof on | typeof connectionOn,
    client: { sessions?: McpProviderSessions.McpProviderSessions["Service"]; state?: string },
  ) =>
    Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const [name, key] =
        "tool" in args
          ? (["t3_portal_tool_update", "portal-tool"] as const)
          : (["t3_portal_connection_update", "portal-connection"] as const);
      const request = Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined);
      const events = yield* toolkit.handle(name, args).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provideService(McpClientInput.McpClientInput, {
          request,
          sessions: client.sessions,
        }),
        Effect.provideService(
          McpSchema.McpRequestContext,
          McpSchema.McpRequestContext.of({
            clientId: 1,
            protocolVersion: "2026-07-28",
            clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
            ...(client.state === undefined
              ? {}
              : {
                  inputResponses: { [key]: { action: "accept" } },
                  requestState: client.state,
                }),
          }),
        ),
      );
      return { result: events.at(-1)?.result, asked: Ref.getUnsafe(request)?.requestState };
    });
  const provide = (tools: GmackoPortalAdmin.GmackoPortalAdmin["Service"]["tools"]) =>
    Effect.provide(
      layerEnvironment({
        getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
        portal: tools,
      }).pipe(Layer.provideMerge(McpProviderSessions.layer)),
    );

  it.effect("turns a tool off at once, but on only after the person approves it in the app", () => {
    const portal = makePortal();
    return Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.showsApprovalRequests(ProviderInstanceId.make("codex"));

      const paused = yield* call(off, { sessions });
      expect(paused.asked).toBeUndefined();
      expect(paused.result).toMatchObject({
        shared: true,
        connections: [{ tools: [{ name: "whoami", availability: "paused", enabled: false }, {}] }],
      });
      expect(portal.changes).toEqual([{ id: "cloudflare", tool: "whoami", enabled: false }]);

      const asked = yield* call(on, { sessions });
      expect(asked.result).toMatchObject({ code: "capability_denied" });
      // A client that replies "accept" without the person's answer in the app enables nothing.
      const unconfirmed = yield* call(on, { sessions, state: asked.asked! });
      expect(unconfirmed.result).toMatchObject({
        code: "capability_denied",
        message: expect.stringContaining("no approval from the person"),
      });
      expect(portal.changes).toHaveLength(1);

      const again = yield* call(on, { sessions });
      yield* sessions.answerApprovalRequests(threadId, question, true);
      const approved = yield* call(on, { sessions, state: again.asked! });
      expect(approved.result).toMatchObject({
        connections: [{ tools: [{}, { name: "execute", effect: "write", enabled: true }] }],
      });
      expect(portal.changes.at(-1)).toEqual({ id: "cloudflare", tool: "execute", enabled: true });
    }).pipe(provide(portal.tools));
  });

  it.effect("turns a connection off at once, and on with all its tools after one approval", () => {
    const portal = makePortal();
    return Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      yield* sessions.showsApprovalRequests(ProviderInstanceId.make("codex"));

      const off = yield* call({ ...connectionOn, enabled: false }, { sessions });
      expect(off.asked).toBeUndefined();
      expect(off.result).toMatchObject({ connections: [{ id: "cloudflare", enabled: false }] });

      const asked = yield* call(connectionOn, { sessions });
      expect(asked.result).toMatchObject({ code: "capability_denied" });
      expect(portal.connectionChanges).toEqual([{ id: "cloudflare", enabled: false }]);
      yield* sessions.answerApprovalRequests(
        threadId,
        "Turn on the cloudflare connection with 1 tool (1 read) in the shared Gmacko Portal? 1 tool you paused stays paused. Every client on the account can call them when Gatekeeper allows.",
        true,
      );
      const approved = yield* call(connectionOn, { sessions, state: asked.asked! });
      expect(approved.asked).toBeUndefined();
      expect(approved.result).toMatchObject({
        connections: [{ enabled: true, tools: [{ enabled: true }, { enabled: false }] }],
      });
      expect(portal.connectionChanges.at(-1)).toEqual({ id: "cloudflare", enabled: true });
      expect(portal.changes).toEqual([]);
    }).pipe(provide(portal.tools));
  });

  it.effect("refuses to turn a tool on where the person cannot answer in the app", () => {
    const portal = makePortal();
    return Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      for (const client of [{}, { sessions }]) {
        const { result, asked } = yield* call(on, client);
        expect(result).toMatchObject({
          code: "capability_denied",
          message: expect.stringContaining("cannot ask the person"),
        });
        expect(asked).toBeUndefined();
      }
      const unreviewed = yield* call({ ...on, tool: "purge" }, { sessions });
      expect(unreviewed.result).toMatchObject({ code: "invalid_request" });
      expect(portal.changes).toEqual([]);
    }).pipe(provide(portal.tools));
  });
});

it.effect("t3_mcp_server_update sets how a command server starts, in its own scope", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const update = Effect.fnUntraced(function* (input: {
      readonly projectId?: typeof projectId;
      readonly server: { readonly command: string; readonly eager?: boolean };
    }) {
      const result = yield* toolkit
        .handle("t3_mcp_server_update", { name: "watcher", ...input })
        .pipe(Stream.unwrap, Stream.runCollect);
      return result.at(-1)?.result;
    });
    expect(yield* update({ server: { command: "watch", eager: true } })).toMatchObject({
      servers: { watcher: { command: "watch", eager: true } },
    });
    yield* update({ projectId, server: { command: "own", eager: false } });
    // Left out, the project's choice stays.
    yield* update({ projectId, server: { command: "own-2" } });
    const saved = yield* settings.getSettings;
    expect(saved.eagerMcpServers).toEqual(["watcher"]);
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers?.watcher).toMatchObject({
      transport: { command: "own-2" },
      eager: false,
    });
  }).pipe(Effect.provide(layerEnvironment())),
);

const layerSaturatedWindows = () => {
  let reads = 0;
  return Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, "win32"),
    Layer.succeed(WindowsFixedDrives.NativeModulePath, null),
    Layer.succeed(HostResources.HostSystemProbes, {
      statfs: () => Promise.resolve({ bavail: 2 ** 30, blocks: 2 ** 31, bsize: 512 }),
      realpath: (path) => Promise.resolve(path),
      // Every CPU is fully busy between readings; Windows always reports a zero load average.
      cpus: () => {
        const times = { user: 100 * reads++, nice: 0, sys: 0, idle: 0, irq: 0 };
        return Array.from({ length: 8 }, () => ({ times }));
      },
      totalmem: () => 16 * 1024 ** 3,
      freemem: () => 64 * 1024 ** 2,
      loadavg: () => [0, 0, 0],
      availableParallelism: () => 8,
    }),
  );
};

it.effect("t3_environment_read never calls a saturated Windows machine calm", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const readMachine = Effect.gen(function* () {
      const fiber = yield* toolkit
        .handle("t3_environment_read", {})
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      const result = (yield* Fiber.join(fiber)).at(-1)?.result;
      return result !== undefined && "machine" in result ? result.machine : undefined;
    });
    yield* readMachine;
    const machine = yield* readMachine;

    expect(machine?.cpuUsedPercent).toBe(100);
    expect(machine?.pressure.cpu).not.toBe("none");
    expect(machine?.pressure.memory).not.toBe("none");
    expect(machine?.pressure.io).not.toBe("none");
  }).pipe(Effect.provide(layerEnvironment({ host: layerSaturatedWindows() }))),
);

it.effect("a link carries unmeasured pressure in a form older servers still decode", () => {
  const read = (params: { readonly environmentId?: EnvironmentId }) =>
    Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const fiber = yield* toolkit
        .handle("t3_environment_read", params)
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      const result = (yield* Fiber.join(fiber)).at(-1)?.result;
      if (result === undefined || !("machine" in result)) return yield* Effect.die("no machine");
      return result;
    });
  return Effect.gen(function* () {
    const answer = yield* Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return yield* read({}).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          thread: undefined,
          client: { sessionId: "link", label: "Peer", access: "full-access", linked: true },
        }),
      );
    }).pipe(Effect.provide(layerEnvironment({ host: layerSaturatedWindows() })));
    expect(answer.machine?.pressure).toEqual({
      memory: "none",
      cpu: "none",
      io: "none",
      disk: "none",
    });

    const shown = yield* read({ environmentId: EnvironmentId.make("windows-peer") }).pipe(
      Effect.provide(
        layerEnvironment({
          peerCall: () => Effect.succeed(answer as never),
        }),
      ),
    );
    expect(shown.machine?.pressure).toEqual({
      memory: "unknown",
      cpu: "unknown",
      io: "unknown",
      disk: "none",
    });
    expect(shown.machine).not.toHaveProperty("unmeasuredPressure");
  });
});

it("preferences cuts writing-style instructions at a whole grapheme", () => {
  const view = (customInstructions: string) =>
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        customInstructions,
      },
    }).sourceControlWritingStyle;

  expect(view(`${"a".repeat(3999)}🇺🇸`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
  expect(view(`${"a".repeat(3999)}ကါ`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
});

it.effect(
  "instance maintenance denies outside clients and plan-mode calls before invoking a service",
  () =>
    Effect.gen(function* () {
      for (const mode of ["outside", "plan", "supervised"] as const) {
        yield* Effect.gen(function* () {
          const toolkit = yield* EnvironmentToolkit;
          const result = yield* toolkit
            .handle("t3_environment_update", { action: "check" })
            .pipe(Stream.unwrap, Stream.runCollect);
          expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
          if (mode === "outside") {
            const saved = yield* toolkit
              .handle("t3_mcp_servers_read", {})
              .pipe(Stream.unwrap, Stream.runCollect);
            expect(saved.at(-1)?.result).toMatchObject({ code: "capability_denied" });
          }
          const portal = yield* toolkit
            .handle("t3_mcp_server_update", { name: "gmacko", server: { portalOnly: false } })
            .pipe(Stream.unwrap, Stream.runCollect);
          expect(portal.at(-1)?.result).toMatchObject({ code: "capability_denied" });
        }).pipe(
          Effect.provide(
            layerEnvironment({
              getThreadShell: () =>
                Effect.succeed(
                  liveThreadShell(threadId, {
                    interactionMode: mode === "plan" ? "plan" : "default",
                    runtimeMode: mode === "supervised" ? "approval-required" : "full-access",
                  }),
                ),
              ...(mode === "outside"
                ? {
                    client: {
                      label: "outside",
                      sessionId: "session",
                      access: "full-access" as const,
                    },
                  }
                : {}),
            }),
          ),
        );
      }
    }),
);

it.effect("stages and applies only the offered version, with fresh authority at handoff", () => {
  const requests: ServerSelfUpdateInput[] = [];
  let live = true;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const update = (action: "check" | "stage" | "apply", targetVersion?: string) =>
      toolkit
        .handle("t3_environment_update", { action, ...(targetVersion ? { targetVersion } : {}) })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((items) => items.at(-1)?.result),
        );
    expect(yield* update("check")).toMatchObject({
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      status: "available",
    });
    expect(yield* update("apply")).toMatchObject({ code: "invalid_request" });
    expect(yield* update("apply", "1.2.0")).toMatchObject({ code: "invalid_request" });
    expect(yield* update("stage", "1.1.0")).toMatchObject({ status: "staged" });
    expect(yield* update("apply", "1.1.0")).toMatchObject({ status: "handoff" });
    live = false;
    expect(yield* update("apply", "1.1.0")).toMatchObject({ code: "parent_not_active" });
    expect(requests).toEqual([
      { targetVersion: "1.1.0", stageOnly: true },
      { targetVersion: "1.1.0", stageOnly: false },
    ]);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        getThreadShell: () =>
          Effect.sync(() =>
            live ? liveThreadShell(threadId) : liveThreadShell(threadId, { activeRunId: null }),
          ),
        runtime: { T3CODE_MCP_ALLOW_UPDATES: "1" },
        update: (request) =>
          Effect.sync(() => {
            requests.push(request);
            return { targetVersion: request.targetVersion, method: "boot-service" as const };
          }),
      }),
    ),
  );
});

it.effect.each([
  ["0.9.0", "invalid_request"],
  ["1.1.0-nightly.20261212.1", "orchestration_error"],
  ["invalid", "orchestration_error"],
] as const)("refuses an older or off-track release %s", ([availableVersion, code]) =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_environment_update", { action: "apply", targetVersion: availableVersion })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
        runtime: { T3CODE_MCP_ALLOW_UPDATES: "1" },
        availableVersion,
      }),
    ),
  ),
);

it.effect("rechecks the grant after a service download before the launcher takes over", () => {
  let active = true;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_environment_update", { action: "apply", targetVersion: "1.1.0" })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
        runtime: { T3CODE_MCP_ALLOW_UPDATES: "1" },
        credentialActive: Effect.sync(() => active),
        update: (_, progress) =>
          Effect.gen(function* () {
            active = false;
            yield* progress!("installing");
            return yield* Effect.die("must not install after revocation");
          }),
      }),
    ),
  );
});

it.effect.each([
  ["changed", "orchestration_error"],
  ["revoked", "capability_denied"],
] as const)(
  "stops before committing a desktop update when the release or grant is %s",
  ([scenario, code]) => {
    let active = true;
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const result = yield* toolkit
        .handle("t3_environment_update", { action: "apply", targetVersion: "1.1.0" })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(result.at(-1)?.result).toMatchObject({ code });
      expect(JSON.stringify(result)).not.toContain("local-only-install");
    }).pipe(
      Effect.provide(
        layerEnvironment({
          getThreadShell: () => Effect.die("linked clients have no local thread"),
          runtime: { T3CODE_MCP_ALLOW_UPDATES: "1" },
          desktop: true,
          client: { sessionId: "peer", label: "paired", linked: true, access: "full-access" },
          credentialActive: Effect.sync(() => active),
          update: () =>
            Effect.sync(() => {
              active = scenario !== "revoked";
              return {
                targetVersion: scenario === "changed" ? "1.2.0" : "1.1.0",
                method: "desktop-app" as const,
                desktopUpdateToken: "local-only-install",
              };
            }),
        }),
      ),
    );
  },
);

it.effect("refuses update installation and Rex access without an explicit host grant", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_environment_update", { action: "apply", targetVersion: "1.1.0" })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
    const rex = yield* toolkit
      .handle("t3_rex", { action: "list" })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(rex.at(-1)?.result).toMatchObject({ code: "capability_denied" });
  }).pipe(
    Effect.provide(
      layerEnvironment({ getThreadShell: () => Effect.succeed(liveThreadShell(threadId)) }),
    ),
  ),
);

it.effect("refuses to dispatch Rex commands through an inherited remote server", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_rex", { action: "list" })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
        runtime: { T3CODE_REX_SESSION: "session-1", REX_SERVER: "somewhere-else" },
      }),
    ),
  ),
);

it.effect(
  "keeps Rex calls on the host-approved session and requires a matching block for captures",
  () => {
    const invoked: ProcessRunner.ProcessRunInput[] = [];
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const run = (args: {
        action: "run" | "capture" | "list";
        sessionId?: string;
        command?: string[];
        blockId?: string;
      }) =>
        toolkit.handle("t3_rex", args).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((items) => items.at(-1)?.result),
        );
      expect(yield* run({ action: "list" })).toEqual({
        sessionId: "session-1",
        blockIds: ["block-1"],
      });
      expect(
        yield* run({ action: "run", sessionId: "session-2", command: ["echo", "hello"] }),
      ).toMatchObject({ code: "capability_denied" });
      expect(
        yield* run({ action: "capture", sessionId: "session-1", blockId: "other" }),
      ).toMatchObject({ code: "invalid_request" });
      expect(
        yield* run({ action: "run", sessionId: "session-1", command: ["echo", "hello world"] }),
      ).toEqual({ sessionId: "session-1", blockIds: ["block-2"] });
      expect(
        yield* run({ action: "capture", sessionId: "session-1", blockId: "block-1" }),
      ).toMatchObject({ text: "hello world" });
      const runs = invoked.filter(({ args }) => args.includes("run"));
      expect(runs).toHaveLength(1);
      expect(runs[0]?.args.slice(-3)).toEqual(["--", "echo", "hello world"]);
      expect(invoked.filter(({ args }) => args.includes("capture"))).toHaveLength(1);
      for (const { args } of invoked) {
        expect(args).toContain("--autostart=false");
        if (args.includes("session")) {
          expect(args).toContain("--short=false");
        } else {
          expect(args).toContain("session-1");
        }
      }
    }).pipe(
      Effect.provide(
        layerEnvironment({
          getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
          runtime: { T3CODE_REX_SESSION: "session-1" },
          run: (input) =>
            Effect.sync(() => {
              invoked.push(input);
              return {
                stdout: input.args.includes("session")
                  ? "different-session\nsession-1\n"
                  : input.args.includes("run")
                    ? '{"block_ids":["block-2"]}'
                    : input.args.includes("capture")
                      ? "hello world"
                      : "block-1\n",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                stdoutTruncated: false,
                stderrTruncated: false,
                timedOut: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        }),
      ),
    );
  },
);
