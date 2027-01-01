import { graphemePrefixByCodePoints } from "@t3tools/shared/graphemes";

import {
  type GmackoPortalConnection,
  type McpOAuthSettings,
  type McpServerConfig,
  type McpServerProjectOverride,
  type McpServerVariable,
} from "@t3tools/contracts/agentTools";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProjectId, SecretRef } from "@t3tools/contracts/baseSchemas";
import type { HostPressureKind } from "@t3tools/contracts/resourceTelemetry";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  GMACKO_SERVER,
  gmackoPortalConnection,
  isGmackoHostedServer,
  isGmackoMachineServer,
} from "@t3tools/shared/gmackoPortal";
import { portalTools } from "@t3tools/shared/gmackoPortalAdmin";

import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";

import { mcpServerStartsEagerly } from "@t3tools/shared/agentTools";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Instance from "../../../environment/InstanceOperations.ts";
import * as LinkedMcp from "../../../environment/LinkedMcp.ts";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as GmackoPortalAdmin from "../../GmackoPortalAdmin.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { EnvironmentToolkit } from "./tools.ts";

function cutInstructions(text: string, limit: number) {
  const kept = graphemePrefixByCodePoints(text, limit);
  return { text: kept, truncated: kept.length < text.length };
}

export function preferences(settings: ServerSettings) {
  const {
    environmentName,
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity,
    sourceControlWritingStyle,
  } = settings;
  const instructions = cutInstructions(sourceControlWritingStyle.customInstructions, 4000);
  return {
    environmentName,
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    backgroundActivity: { profile: backgroundActivity.profile },
    sourceControlWritingStyle: {
      ...sourceControlWritingStyle,
      customInstructions: instructions.text,
      truncated: instructions.truncated,
    },
  };
}
type McpServerEntry = McpServerConfig | McpServerProjectOverride;

/** MCP servers as `t3_mcp_servers_read` shows them: a secret only as `{ stored }`. */
function mcpServersView(settings: ServerSettings, projectId?: ProjectId) {
  const servers =
    projectId === undefined
      ? settings.mcpServers
      : (settings.projectSettingsOverrides[projectId]?.mcpServers ?? {});
  const values = (variables: ReadonlyArray<McpServerVariable>) =>
    Object.fromEntries(
      variables.map((variable) => [
        variable.name,
        variable.sensitive ? { stored: variable.value !== "" } : variable.value,
      ]),
    );
  return {
    portalOnly: settings.gmackoPortalOnly,
    ...(settings.gmackoPortalMachineServers.length
      ? { machineServers: settings.gmackoPortalMachineServers }
      : {}),
    ...(settings.gmackoPortalHostedServers.length
      ? { hostedServers: settings.gmackoPortalHostedServers }
      : {}),
    servers: Object.fromEntries(
      Object.entries(servers).map(([name, { enabled, transport }]) => [
        name,
        transport === undefined
          ? { enabled }
          : transport.type === "stdio"
            ? {
                enabled,
                command: transport.command,
                args: transport.args,
                ...(mcpServerStartsEagerly(settings, projectId, name) ? { eager: true } : {}),
                env: values(transport.env),
              }
            : {
                enabled,
                url: transport.url,
                headers: values(transport.headers),
                ...(transport.auth === undefined ? {} : { auth: transport.auth }),
                ...(transport.oauth === undefined
                  ? {}
                  : {
                      oauth: {
                        clientId: transport.oauth.clientId,
                        ...(transport.oauth.clientSecret === undefined
                          ? {}
                          : {
                              clientSecret: transport.oauth.clientSecret.sensitive
                                ? { stored: transport.oauth.clientSecret.value !== "" }
                                : transport.oauth.clientSecret.value,
                            }),
                      },
                    }),
              },
      ]),
    ),
  };
}

type McpValue =
  | string
  | { readonly secretRef: SecretRef; readonly prefix?: string }
  | { readonly stored: true };
interface McpServerInput {
  readonly enabled?: boolean;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: { readonly [name: string]: McpValue };
  readonly eager?: boolean;
  readonly url?: string;
  readonly headers?: { readonly [name: string]: McpValue };
  readonly auth?: McpOAuthSettings;
  readonly oauth?: { readonly clientId: string; readonly clientSecret?: McpValue };
}
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const mcpServerConfig = Effect.fn("EnvironmentToolkit.mcpServerConfig")(function* (
  server: McpServerInput,
  existing: McpServerEntry | undefined,
  projectId: ProjectId | undefined,
) {
  if (server.enabled !== undefined && Object.keys(server).length === 1) {
    if (!existing?.transport) return yield* invalid("No MCP server by that name to switch.");
    return { ...existing, transport: existing.transport, enabled: server.enabled };
  }
  if ((server.command === undefined) === (server.url === undefined)) {
    return yield* invalid("Give either `command` or `url`.");
  }
  if (server.command !== undefined && server.headers !== undefined) {
    return yield* invalid("`headers` go with `url`.");
  }
  if (
    server.url !== undefined &&
    (server.args !== undefined || server.env !== undefined || server.eager !== undefined)
  ) {
    return yield* invalid("`args`, `env` and `eager` go with `command`.");
  }
  if (server.command !== undefined && server.oauth !== undefined) {
    return yield* invalid("`oauth` goes with `url`.");
  }
  if (server.auth !== undefined) {
    if (server.url === undefined) return yield* invalid("`auth` goes with `url`.");
    if (
      server.oauth !== undefined ||
      Object.keys(server.headers ?? {}).some((key) => key.trim().toLowerCase() === "authorization")
    ) {
      return yield* invalid("Use `auth` without `oauth` or an Authorization header.");
    }
  }
  const entries = Object.entries(
    (server.command === undefined ? server.headers : server.env) ?? {},
  );
  // Keys are stored per transport (env or header), so one survives only on the same transport.
  const transport = existing?.transport;
  const sameTransport =
    transport !== undefined && (server.command !== undefined) === (transport.type === "stdio");
  const stored = new Set(
    (!sameTransport ? [] : transport.type === "stdio" ? transport.env : transport.headers).flatMap(
      (variable) => (variable.sensitive && variable.value !== "" ? [variable.name] : []),
    ),
  );
  // Checked before any secretRef is used: each one is good for a single save.
  for (const [name, value] of entries) {
    if (typeof value === "string") continue;
    if ("stored" in value && !stored.has(name)) {
      return yield* invalid(`No secret is stored for ${name}.`);
    }
    if ("secretRef" in value && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  const oauthSecret = server.oauth?.clientSecret;
  const storedOAuthSecret =
    transport?.type === "http" &&
    transport.oauth?.clientSecret?.sensitive === true &&
    transport.oauth.clientSecret.value !== "";
  if (oauthSecret !== undefined && typeof oauthSecret !== "string") {
    if ("stored" in oauthSecret && !storedOAuthSecret) {
      return yield* invalid("No OAuth client secret is stored for this server.");
    }
    if ("secretRef" in oauthSecret && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  const secretRequests = yield* SecretRequests.SecretRequests;
  const variables = yield* Effect.forEach(
    entries,
    ([name, value]): Effect.Effect<McpServerVariable, OrchestratorMcpFailure> =>
      typeof value === "string"
        ? Effect.succeed({ name, value, sensitive: false })
        : "stored" in value
          ? Effect.succeed({ name, value: "", sensitive: true, valueRedacted: true })
          : secretRequests.consume({ ref: value.secretRef, projectId: projectId! }).pipe(
              Effect.mapError((error) => invalid(error.message)),
              Effect.map((secret) => ({
                name,
                value: (value.prefix ?? "") + secret,
                sensitive: true,
              })),
            ),
  );
  const clientSecret =
    oauthSecret === undefined
      ? undefined
      : typeof oauthSecret === "string"
        ? { value: oauthSecret, sensitive: false }
        : "stored" in oauthSecret
          ? { value: "", sensitive: true, valueRedacted: true }
          : yield* secretRequests
              .consume({ ref: oauthSecret.secretRef, projectId: projectId! })
              .pipe(
                Effect.mapError((error) => invalid(error.message)),
                Effect.map((secret) => ({
                  value: (oauthSecret.prefix ?? "") + secret,
                  sensitive: true,
                })),
              );
  const oauth =
    server.oauth === undefined
      ? {}
      : {
          oauth: {
            clientId: server.oauth.clientId,
            ...(clientSecret === undefined ? {} : { clientSecret }),
          },
        };
  return {
    enabled: server.enabled ?? true,
    transport:
      server.command === undefined
        ? {
            type: "http" as const,
            url: server.url!,
            headers: variables,
            ...(server.auth ? { auth: server.auth } : {}),
            ...oauth,
          }
        : {
            type: "stdio" as const,
            command: server.command,
            args: server.args ?? [],
            env: variables,
          },
  } satisfies McpServerConfig;
});

/** A project's entry: its own server, or with only `enabled`, a switch on the environment's. */
const projectServerEntry = Effect.fn("EnvironmentToolkit.projectServerEntry")(function* (
  server: McpServerInput,
  existing: McpServerProjectOverride | undefined,
  inherited: McpServerConfig | undefined,
  projectId: ProjectId | undefined,
) {
  if (server.command !== undefined || server.url !== undefined || existing?.transport) {
    const config = yield* mcpServerConfig(server, existing, projectId);
    return server.eager === undefined ? config : { ...config, eager: server.eager };
  }
  if (server.enabled === undefined || Object.keys(server).length !== 1) {
    return yield* invalid(
      "Give `command` or `url`, or only `enabled` to switch the environment's.",
    );
  }
  if (inherited === undefined) {
    return yield* invalid("The environment has no server by that name to switch.");
  }
  return { enabled: server.enabled } satisfies McpServerProjectOverride;
});

const requireProject = Effect.fn("EnvironmentToolkit.requireProject")(function* (
  projectId: ProjectId,
) {
  const projects = yield* Project.ProjectService;
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) return yield* invalid("The project was not found.");
});

type PortalView = Pick<
  GmackoPortalAdmin.PortalTools,
  "shared" | "connections" | "canManageTools" | "gatekeeper"
>;

/** What agents see of a portal: each reviewed tool's state, never grants or account activity. */
function portalView(portal: PortalView, connection?: string) {
  return {
    shared: portal.shared,
    connections: portal.connections
      .filter(({ id }) => connection === undefined || id === connection)
      .map((entry) => ({
        id: entry.id,
        label: entry.label,
        enabled: entry.enabled,
        tools: portalTools(portal, entry).map(({ name, effect, availability, enabled }) => ({
          name,
          ...(effect === undefined ? {} : { effect }),
          availability,
          enabled,
        })),
      })),
  };
}

const portalFailure = (error: { readonly detail: string }) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.detail });

const PORTAL_REFUSED = {
  declined: "The person declined. It stays off. Do not ask again unless they request it.",
  unconfirmed:
    "T3 Code has no approval from the person for this change. It stays off. Call again to ask.",
  unavailable:
    "T3 Code cannot ask the person in the app from this thread, so it stays off. Ask them to turn it on in mobile Settings → Agents → Gmacko Portal MCP → Manage portal → Tools.",
  // Never read: the question is this call's answer.
  asked: "Waiting for approval.",
} as const;

const portalName = (shared: boolean) =>
  shared ? "the shared Gmacko Portal" : "this environment's Gmacko Portal";
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** What turning a connection on with all its tools turns on, as the person approves it. */
function connectionTools(portal: PortalView, entry: GmackoPortalConnection) {
  const paused = new Set(entry.pausedTools);
  const tools = portalTools(portal, entry).filter(({ name }) => !paused.has(name));
  const effects = (["read", "write", "destructive", undefined] as const).flatMap((effect) => {
    const n = tools.filter((tool) => tool.effect === effect).length;
    return n === 0 ? [] : [`${n} ${effect ?? "of unknown effect"}`];
  });
  return {
    summary: `${count(tools.length, "tool")}${effects.length ? ` (${effects.join(", ")})` : ""}`,
    paused: entry.tools.length - tools.length,
  };
}

const readPortal = Effect.gen(function* () {
  yield* access;
  const admin = yield* GmackoPortalAdmin.GmackoPortalAdmin;
  return yield* admin.tools.pipe(Effect.mapError(portalFailure));
});

const GB = 1e9;
const gigabytes = (bytes: number) => Math.round((bytes / GB) * 10) / 10;

const withUnknown = <Level extends string>(
  pressure: Readonly<Record<HostPressureKind, Level>>,
  unmeasured: ReadonlyArray<HostPressureKind>,
) => {
  const level = (kind: HostPressureKind) =>
    unmeasured.includes(kind) ? ("unknown" as const) : pressure[kind];
  return { memory: level("memory"), cpu: level("cpu"), io: level("io"), disk: level("disk") };
};

const machine = Effect.gen(function* () {
  const { client } = yield* McpInvocationContext.McpInvocationContext;
  const linked = client?.linked === true;
  const hostResources = yield* HostResources.HostResources;
  const [snapshot, pressure] = yield* Effect.all([hostResources.read, hostResources.readPressure], {
    concurrency: "unbounded",
  });
  return {
    pressure: withUnknown(pressure, linked ? [] : pressure.unmeasured),
    ...(linked ? { unmeasuredPressure: pressure.unmeasured } : {}),
    cpuCount: snapshot.cpuCount,
    cpuUsedPercent:
      snapshot.cpuUtilization === null ? null : Math.round(snapshot.cpuUtilization * 100),
    memoryAvailableGb: gigabytes(snapshot.availableMemoryBytes),
    memoryTotalGb: gigabytes(snapshot.totalMemoryBytes),
    diskFreeGb:
      snapshot.diskFreeBytes === undefined || snapshot.diskFreeBytes === null
        ? null
        : gigabytes(snapshot.diskFreeBytes),
  };
});

const access = Effect.gen(function* () {
  const context = yield* readCaller();
  const environment = yield* Environment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  if (descriptor.environmentId !== context.scope.environmentId)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential belongs to another environment.",
    });
  return { ...context, descriptor, settings: yield* Settings.ServerSettingsService };
});

export const layer = McpToolAccess.toLayer(EnvironmentToolkit, {
  t3_linked_mcp: McpToolAccess.writesEnvironment(
    (input, check) =>
      Effect.gen(function* () {
        const operations = yield* LinkedMcp.LinkedMcp;
        const { scope } = yield* access;
        if (!scope.credentialActive || scope.linkedEnvironments === false) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Use an active link to another T3 environment.",
          });
        }
        return yield* operations.use(input, scope.client, check);
      }),
    { instanceOnly: true },
  ),
  t3_environment_update: McpToolAccess.writesEnvironment(
    (input, check) =>
      Effect.gen(function* () {
        const operations = yield* Instance.InstanceOperations;
        const { descriptor } = yield* access;
        return yield* operations.update(input, descriptor, check);
      }),
    { instanceOnly: true },
  ),
  t3_rex: McpToolAccess.writesEnvironment(
    (input, check) =>
      Effect.gen(function* () {
        const operations = yield* Instance.InstanceOperations;
        yield* access;
        return yield* operations.rex(input, check);
      }),
    { instanceOnly: true },
  ),
  t3_environment_read: McpToolAccess.afterForwarding(
    McpToolAccess.reads(() =>
      Effect.gen(function* () {
        const { descriptor, settings } = yield* access;
        const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        return {
          environmentId: descriptor.environmentId,
          label: descriptor.label,
          serverVersion: descriptor.serverVersion,
          platform: descriptor.platform,
          preferences: preferences(current),
          machine: yield* machine,
        };
      }),
    ),
    (_params, _environmentId, result) => {
      if (result.machine === undefined) return Effect.succeed(result);
      const { unmeasuredPressure = [], ...machine } = result.machine;
      return Effect.succeed({
        ...result,
        machine: { ...machine, pressure: withUnknown(machine.pressure, unmeasuredPressure) },
      });
    },
  ),
  t3_environment_preferences_update: McpToolAccess.writesEnvironment((patch, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const { settings } = yield* access;
        return preferences(
          yield* settings.updateSettings(patch).pipe(Effect.mapError(unavailable)),
        );
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
  t3_portal_tools_read: McpToolAccess.readsInstance(({ connection }) =>
    Effect.gen(function* () {
      const portal = yield* readPortal;
      if (connection !== undefined && !portal.connections.some(({ id }) => id === connection)) {
        return yield* invalid(`The portal has no connection named ${connection}.`);
      }
      return portalView(portal, connection);
    }),
  ),
  t3_portal_tool_update: McpToolAccess.writesEnvironment(
    ({ connection, tool, enabled }, check) =>
      Effect.gen(function* () {
        const portal = yield* readPortal;
        const entry = portal.connections.find(({ id }) => id === connection);
        const current = entry && portalTools(portal, entry).find(({ name }) => name === tool);
        if (!entry || !current) {
          return yield* invalid(
            `${connection}/${tool} is not a reviewed portal tool. Only tools listed by t3_portal_tools_read can be turned on.`,
          );
        }
        if (current.enabled === null) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: !entry.enabled
              ? "The connection is off. Turn it on with t3_portal_connection_update, or the person can turn it on in Manage portal → Tools."
              : portal.canManageTools
                ? "This portal does not report paused tools, so T3 cannot change them. Update the portal."
                : "This portal sign-in cannot change tools. Sign in again with Manage portal connections selected.",
          });
        }
        if (current.enabled === enabled) return portalView(portal, connection);
        // Full access does not cover granting new cloud tools: the person approves each one.
        if (enabled) {
          const target = `${connection}/${tool}`;
          const answer = yield* McpClientInput.askApproval({
            key: "portal-tool",
            personOnly: true,
            // The digest makes an answer count only for the version of the tool it was given for.
            state: `${portal.shared ? "shared" : "environment"} ${target} on ${current.digest ?? ""}`,
            message: `Turn on ${target}${current.effect ? ` (${current.effect})` : ""} in ${portalName(portal.shared)}?${current.review === "changed" ? " It changed since it was last turned on." : ""} Every client on the account can call it when Gatekeeper allows.`,
          });
          if (answer !== "accepted") {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: PORTAL_REFUSED[answer],
            });
          }
          // The thread's modes may have changed while the person decided.
          yield* check;
        }
        const after = yield* portal
          .setTool({
            id: connection,
            tool,
            enabled,
            ...(enabled && current.digest ? { digest: current.digest } : {}),
          })
          .pipe(Effect.mapError(portalFailure));
        return portalView({ ...after, shared: portal.shared }, connection);
      }),
    { instanceOnly: true },
  ),
  t3_portal_connection_update: McpToolAccess.writesEnvironment(
    ({ connection, enabled }, check) =>
      Effect.gen(function* () {
        const portal = yield* readPortal;
        const entry = portal.connections.find(({ id }) => id === connection);
        if (!entry) return yield* invalid(`The portal has no connection named ${connection}.`);
        if (entry.enabled === enabled) return portalView(portal, connection);
        if (enabled) {
          if (!portal.canManageTools) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message:
                "This portal sign-in cannot turn connections on. Sign in again with Manage portal connections selected.",
            });
          }
          const { summary, paused } = connectionTools(portal, entry);
          // The state carries the summary, so an answer counts only for the tools the person saw.
          const answer = yield* McpClientInput.askApproval({
            key: "portal-connection",
            personOnly: true,
            state: `${portal.shared ? "shared" : "environment"} connection ${connection} on ${summary}`,
            message: `Turn on the ${connection} connection with ${summary} in ${portalName(portal.shared)}?${paused ? ` ${count(paused, "tool")} you paused ${paused === 1 ? "stays" : "stay"} paused.` : ""} Every client on the account can call them when Gatekeeper allows.`,
          });
          if (answer !== "accepted") {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: PORTAL_REFUSED[answer],
            });
          }
          // The thread's modes may have changed while the person decided.
          yield* check;
        }
        const after = yield* portal
          .setConnection({ id: connection, enabled })
          .pipe(Effect.mapError(portalFailure));
        return portalView({ ...after, shared: portal.shared }, connection);
      }),
    { instanceOnly: true },
  ),
  t3_mcp_servers_read: McpToolAccess.readsInstance(({ projectId }) =>
    Effect.gen(function* () {
      const { settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      if (projectId !== undefined) yield* requireProject(projectId);
      return mcpServersView(current, projectId);
    }),
  ),
  t3_mcp_server_update: McpToolAccess.writesEnvironment(
    ({ projectId, name, server }, check) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const update = Effect.gen(function* () {
          const { caller } = yield* check;
          const { settings } = yield* access;
          const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
          if (
            server?.eager !== undefined &&
            isManagedSettingPath(settings.managedPolicy, "eagerMcpServers")
          )
            return yield* invalid("A policy sets which servers start with every session.");
          if (
            server?.portalOnly !== undefined ||
            server?.machineServers !== undefined ||
            server?.hostedServers !== undefined
          ) {
            if (
              name !== GMACKO_SERVER ||
              projectId !== undefined ||
              server.portalOnly === undefined ||
              (!server.portalOnly &&
                (server.machineServers !== undefined || server.hostedServers !== undefined)) ||
              Object.keys(server).some(
                (key) =>
                  key !== "portalOnly" && key !== "machineServers" && key !== "hostedServers",
              )
            ) {
              return yield* invalid(
                "Use portalOnly on the environment's gmacko server. Select servers only when enabling it.",
              );
            }
            const portal = gmackoPortalConnection(current.mcpServers[name]);
            if (server.portalOnly && !portal?.enabled) {
              return yield* invalid(
                "Add and enable the gmacko portal before using portal-only mode.",
              );
            }
            const machineServers = [...new Set(server.machineServers ?? [])];
            for (const local of machineServers) {
              if (!isGmackoMachineServer(local, current.mcpServers[local])) {
                return yield* invalid(
                  "Select only enabled environment stdio or loopback servers without plugins or OAuth.",
                );
              }
            }
            const hostedServers = server.hostedServers ?? [];
            for (const pin of hostedServers) {
              if (pin.projectId !== undefined) yield* requireProject(pin.projectId);
              const local = current.mcpServers[pin.name];
              const entry =
                pin.projectId === undefined
                  ? local
                  : current.projectSettingsOverrides[pin.projectId]?.mcpServers?.[pin.name];
              if (local?.plugin || !isGmackoHostedServer(pin, entry, portal?.origin)) {
                return yield* invalid(
                  "Select an enabled HTTPS server with its exact saved URL, project and local header.",
                );
              }
            }
            const saved = yield* settings
              .updateSettings({
                gmackoPortalOnly: server.portalOnly,
                gmackoPortalMachineServers: machineServers,
                gmackoPortalHostedServers: hostedServers,
              })
              .pipe(Effect.mapError(unavailable));
            return mcpServersView(saved);
          }
          if (projectId !== undefined) {
            yield* requireProject(projectId);
            const entry =
              server === null
                ? null
                : yield* projectServerEntry(
                    server,
                    current.projectSettingsOverrides[projectId]?.mcpServers?.[name],
                    current.mcpServers[name],
                    caller?.projectId,
                  );
            const saved = yield* settings
              .updateProjectMcpServer(projectId, name, entry)
              .pipe(Effect.mapError(unavailable));
            return mcpServersView(saved, projectId);
          }
          const config =
            server === null
              ? null
              : yield* mcpServerConfig(server, current.mcpServers[name], caller?.projectId);
          const saved = yield* (yield* McpSignIn.McpSignIn)
            .saveServer({ threadId: scope.thread?.threadId, name, config, eager: server?.eager })
            .pipe(
              Effect.mapError((error) =>
                error._tag === "ProviderMcpSignInError"
                  ? new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: error.detail,
                    })
                  : unavailable(),
              ),
            );
          return mcpServersView(saved);
        });
        return yield* scope.thread === undefined
          ? update
          : executor.withLock(scope.thread.threadId, update);
      }),
    { instanceOnly: true },
  ),
});
