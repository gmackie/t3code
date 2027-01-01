import { McpServerName } from "@t3tools/contracts/agentTools";
import { ProjectId, SecretRef, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { HostPressureKind, HostPressureLevel } from "@t3tools/contracts/resourceTelemetry";
import {
  BackgroundActivityProfile,
  BackgroundActivityProfileSelection,
  GmackoPortalHostedServer,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import {
  GmackoPortalConnectionChange,
  GmackoPortalToolChange,
  McpOAuthSettings,
} from "@t3tools/contracts/agentTools";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Instance from "../../../environment/InstanceOperations.ts";
import * as LinkedMcp from "../../../environment/LinkedMcp.ts";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as GmackoPortalAdmin from "../../GmackoPortalAdmin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const PreferenceFields = {
  environmentName: ServerSettings.fields.environmentName,
  defaultThreadEnvMode: ServerSettings.fields.defaultThreadEnvMode,
  newWorktreesStartFromOrigin: ServerSettings.fields.newWorktreesStartFromOrigin,
  enableProviderUpdateChecks: ServerSettings.fields.enableProviderUpdateChecks,
  backgroundActivity: Schema.Struct({ profile: BackgroundActivityProfileSelection }),
  sourceControlWritingStyle: Schema.Struct({
    mode: Schema.String,
    followChangeRequestTemplates: Schema.Boolean,
    customInstructions: Schema.String,
    truncated: Schema.Boolean,
  }),
};
const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    Settings.ServerSettingsService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    HostResources.HostResources,
    McpSignIn.McpSignIn,
  ],
};
const MachinePressureLevel = Schema.Literals([...HostPressureLevel.literals, "unknown"]);
const Machine = Schema.Struct({
  pressure: Schema.Struct({
    memory: MachinePressureLevel,
    cpu: MachinePressureLevel,
    io: MachinePressureLevel,
    disk: MachinePressureLevel,
  }).annotate({
    description:
      "Whether work here is stalling, by cause. `none` is fine even when busy; `elevated` slows agents; `severe` stalls or fails them; `unknown` is not measured there, so go by the numbers.",
  }),
  /** Only between servers: an older one rejects `unknown`, so a link gets `none` and this. */
  unmeasuredPressure: Schema.optionalKey(Schema.Array(HostPressureKind)),
  cpuCount: Schema.Number,
  cpuUsedPercent: Schema.NullOr(Schema.Number),
  memoryAvailableGb: Schema.Number,
  memoryTotalGb: Schema.Number,
  diskFreeGb: Schema.NullOr(Schema.Number),
});
const EnvironmentReadTool = Tool.make("t3_environment_read", {
  ...shared,
  description:
    "Read this server's identity, preferences and current machine load. To pick the least loaded machine, read each linked environment and compare `machine`. Providers and models: `orchestrator_capabilities`.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
  success: Schema.Struct({
    environmentId: ExecutionEnvironmentDescriptor.fields.environmentId,
    label: Schema.String,
    serverVersion: Schema.String,
    platform: ExecutionEnvironmentDescriptor.fields.platform,
    preferences: Schema.Struct(PreferenceFields),
    /** Absent from older servers. */
    machine: Schema.optionalKey(Machine),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const EnvironmentPreferencesTool = Tool.make("t3_environment_preferences_update", {
  ...shared,
  description:
    "Update environment preferences. Live full-access or default caller only. Omitted fields stay; `''` clears.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    environmentName: ServerSettingsPatch.fields.environmentName,
    defaultThreadEnvMode: ServerSettingsPatch.fields.defaultThreadEnvMode,
    newWorktreesStartFromOrigin: ServerSettingsPatch.fields.newWorktreesStartFromOrigin,
    enableProviderUpdateChecks: ServerSettingsPatch.fields.enableProviderUpdateChecks,
    backgroundActivity: Schema.optionalKey(Schema.Struct({ profile: BackgroundActivityProfile })),
    sourceControlWritingStyle: ServerSettingsPatch.fields.sourceControlWritingStyle,
  }),
  success: Schema.Struct(PreferenceFields),
}).annotate(Tool.Destructive, true);
// A secret is never a plain value: settings.json holds plain values as written.
const McpValueRead = Schema.Union([Schema.String, Schema.Struct({ stored: Schema.Boolean })]);
const McpValueWrite = Schema.Union([
  Schema.String,
  Schema.Struct({ secretRef: SecretRef, prefix: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ stored: Schema.Literal(true) }),
]);
const mcpServerFields = <Value extends Schema.Top>(value: Value) =>
  Schema.Struct({
    enabled: Schema.optionalKey(Schema.Boolean),
    command: Schema.optionalKey(TrimmedNonEmptyString),
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    eager: Schema.optionalKey(Schema.Boolean),
    env: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    url: Schema.optionalKey(TrimmedNonEmptyString),
    headers: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    auth: Schema.optionalKey(McpOAuthSettings),
    oauth: Schema.optionalKey(
      Schema.Struct({
        clientId: TrimmedNonEmptyString,
        clientSecret: Schema.optionalKey(value),
      }),
    ),
  });
const mcpShared = {
  ...shared,
  dependencies: [...shared.dependencies, SecretRequests.SecretRequests, Project.ProjectService],
};
const instanceOnly = () =>
  McpInvocationContext.hiddenFromOutsideClients() || McpInvocationContext.linkedCallersOnly();
const mcpServersResult = Schema.Struct({
  portalOnly: Schema.Boolean,
  machineServers: Schema.optionalKey(Schema.Array(McpServerName)),
  hostedServers: Schema.optionalKey(Schema.Array(GmackoPortalHostedServer)),
  servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead)),
});
const McpServersReadTool = Tool.make("t3_mcp_servers_read", {
  ...mcpShared,
  description:
    "List saved MCP servers, or a project's own entries with `projectId`. When `portalOnly` is true, T3 exposes one portal with local controls and explicitly selected machineServers and hostedServers. A secret shows as `{ stored }`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
  }),
  success: mcpServersResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, instanceOnly);
const McpServerUpdateTool = Tool.make("t3_mcp_server_update", {
  ...mcpShared,
  description:
    "Add, replace or remove (`server: null`) an MCP server this environment gives agents. Requires full access and default interaction mode. `eager`: start command servers with every session instead of first use. `command` (+ `args`, `env`) or `url` (+ `headers`). For scoped OAuth use `auth: {type:'oauth', scopes, clientId?}`. For a separately registered client with a secret use `oauth` alone. Values are saved as written, so a secret is `${ENV_VAR}`, `{ secretRef, prefix? }` from `request_secret`, or `{ stored: true }` to keep one. Use only `{ enabled }` to toggle without replacing settings. With `projectId`, change just that project. For an existing gmacko portal use `name: 'gmacko'` and `server: {portalOnly: true}` for just the portal and local T3 controls. To keep selected enabled local stdio or loopback servers inside that portal, include `machineServers` with their saved names in that same server object. For a saved HTTPS tool using a local header, include `hostedServers: [{name, url, projectId?}]` with its exact URL and the owning projectId only inside that entry. Never copy headers. This one call pauses all other servers. Never toggle individual saved servers for this mode. Omitted lists are cleared. Use `{portalOnly: false}` to restore saved servers.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    name: McpServerName,
    server: Schema.NullOr(
      Schema.Struct({
        ...mcpServerFields(McpValueWrite).fields,
        portalOnly: Schema.optionalKey(Schema.Boolean),
        machineServers: Schema.optionalKey(Schema.Array(McpServerName)),
        hostedServers: Schema.optionalKey(Schema.Array(GmackoPortalHostedServer)),
      }),
    ),
  }),
  success: mcpServersResult,
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, instanceOnly);
const instance = {
  ...shared,
  dependencies: [...shared.dependencies, Instance.InstanceOperations],
};
const EnvironmentUpdateTool = Tool.make("t3_environment_update", {
  ...instance,
  description:
    "Check this server's release track. Stage (background service only) or apply with the exact newer targetVersion from check. Apply restarts T3 and may disconnect. Verify the running version before retrying. Full access and host permission required.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...Instance.UpdateInput.fields,
  }),
  success: Instance.UpdateResult,
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, instanceOnly);
const RexTool = Tool.make("t3_rex", {
  ...instance,
  description:
    "Use the host-approved Rex terminal session. List returns sessionId and full block IDs. Run a command argument array in a new pane with sessionId. Capture text with sessionId and blockId. Full access required. Never pass secrets.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...Instance.RexInput.fields,
  }),
  success: Instance.RexResult,
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, instanceOnly);
const LinkedMcpTool = Tool.make("t3_linked_mcp", {
  ...shared,
  dependencies: [...shared.dependencies, LinkedMcp.LinkedMcp],
  description:
    "Use an explicitly shared stdio MCP tool on another T3 environment. Pass environmentId. Use identify to get this incoming link's sessionId for the owner, list with server to see approved tools, or call with server, tool and arguments. Requires full access on both ends. Never pass credentials or local settings.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    ...LinkedMcp.Input.fields,
  }),
  success: LinkedMcp.Result,
})
  .annotate(Tool.Destructive, true)
  .annotate(
    McpSchema.EnabledWhen,
    () => instanceOnly() && McpInvocationContext.hiddenWhileLinksOff(),
  );

const portal = {
  ...shared,
  dependencies: [...shared.dependencies, GmackoPortalAdmin.GmackoPortalAdmin],
};
const PortalToolsResult = Schema.Struct({
  shared: Schema.Boolean.annotate({
    description: "True for the account's shared portal, which every linked machine uses.",
  }),
  connections: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      enabled: Schema.Boolean,
      tools: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          effect: Schema.optionalKey(Schema.Literals(["read", "write", "destructive"])),
          availability: Schema.Literals([
            "available",
            "paused",
            "restricted",
            "unknown",
            "disabled",
            "new",
            "changed",
          ]),
          enabled: Schema.NullOr(Schema.Boolean),
        }),
      ),
    }),
  ),
});
const PortalToolsReadTool = Tool.make("t3_portal_tools_read", {
  ...portal,
  description:
    "List the Gmacko Portal's cloud connections and their reviewed tools: effect, availability and `enabled` (null when this sign-in cannot change it). `restricted` means Gatekeeper policy blocks it; `new` or `changed` means it is off until the person approves it; a tool missing here is not reviewed for the portal and cannot be turned on. Pass `connection` for one.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    connection: Schema.optional(GmackoPortalToolChange.fields.id),
  }),
  success: PortalToolsResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, instanceOnly);
const PortalToolUpdateTool = Tool.make("t3_portal_tool_update", {
  ...portal,
  description:
    "Turn one reviewed Gmacko Portal tool on or off for every client on the account. Requires full access and default interaction mode. Off applies at once. On always asks the person first: call it with tool_call, never code_mode, and do not retry a declined request. Gatekeeper permissions still apply to every call.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    connection: GmackoPortalToolChange.fields.id,
    tool: GmackoPortalToolChange.fields.tool,
    enabled: Schema.Boolean,
  }),
  success: PortalToolsResult,
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, instanceOnly);
const PortalConnectionUpdateTool = Tool.make("t3_portal_connection_update", {
  ...portal,
  description:
    "Turn a Gmacko Portal connection on with every reviewed tool, or off, for every client on the account. Requires full access and default interaction mode. Off applies at once. On asks the person once for the whole connection: call it with tool_call, never code_mode, and do not retry a declined request. Tools the person paused stay paused, and a connection already on is left as it is; use t3_portal_tool_update for one tool. Gatekeeper permissions still apply to every call.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    connection: GmackoPortalConnectionChange.fields.id,
    enabled: GmackoPortalConnectionChange.fields.enabled,
  }),
  success: PortalToolsResult,
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, instanceOnly);

export const EnvironmentToolkit = Toolkit.make(
  LinkedMcpTool,
  EnvironmentUpdateTool,
  RexTool,
  EnvironmentReadTool,
  EnvironmentPreferencesTool,
  McpServersReadTool,
  McpServerUpdateTool,
  PortalToolsReadTool,
  PortalToolUpdateTool,
  PortalConnectionUpdateTool,
);
