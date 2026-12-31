import type { ResolvedMcpServer, ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import type { CuaDriverMcpConfiguration } from "@t3tools/contracts/cua";

export const T3_MCP_PORTAL_NAME = "t3code-gmacko";
export const T3_MCP_PORTAL_BUILTINS: readonly string[] = [
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "task_cancel",
  "t3_thread_wait",
  "t3_background_wait",
  "request_secret",
];
export const T3_MCP_PORTAL_PROXY_TOOLS: readonly string[] = [
  "tool_search",
  "tool_call",
  "code_mode",
];
export const T3_MCP_PORTAL_DIRECT_TOOLS: readonly string[] = [
  ...T3_MCP_PORTAL_BUILTINS,
  ...T3_MCP_PORTAL_PROXY_TOOLS,
  // Stateless push-hook approval needs MCP input_required on the original call.
  "pull_request_create",
];

/** Older ACP bridges and clients still negotiate this header. The portal always advertises the compact catalog. */
export const MCP_TOOL_EXPOSURE_HEADER = "t3-tool-exposure";
/** Sent on Codex's direct-only MCP registration so `tools/list` returns only its direct pair. */
export const MCP_DIRECT_TOOLS_HEADER = "t3-direct-tools";
const CODEX_DIRECT_ONLY_T3_TOOLS = ["t3_thread_wait", "delegate_task"] as const;
export const CODEX_DIRECT_ONLY_T3_TOOL_SET: ReadonlySet<string> = new Set(
  CODEX_DIRECT_ONLY_T3_TOOLS,
);

export type McpToolExposureMode = "deferred" | "deferred-proxy";

export function parseMcpToolExposureMode(
  value: string | undefined,
): McpToolExposureMode | undefined {
  const trimmed = value?.trim();
  return trimmed === "deferred" || trimmed === "deferred-proxy" ? trimmed : undefined;
}

/**
 * The user's tools for one thread, resolved from settings and the thread's overrides when the
 * session is prepared. The portal holds the upstream connections. Adapters
 * receive skill switches and the config fingerprint, without upstream credentials.
 */
export interface McpProviderSessionTools {
  /** Suppress provider-native MCP servers and the Cua Driver for this session; browser tabs stay. */
  readonly portalOnly?: boolean;
  /** Empty for portal sessions. Kept for compatibility with older session resolvers. */
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  /** Skill names hidden from the agent, sorted. */
  readonly disabledSkills: ReadonlyArray<string>;
  /** Servers of the agent's own config the session skips, sorted; absent means none. */
  readonly disabledAgentMcpServers?: ReadonlyArray<string>;
  /**
   * Changes whenever `servers` or `disabledSkills` do, without exposing a
   * secret. Adapters compare it to decide when a live process is stale.
   */
  readonly fingerprint: string;
}

export const EMPTY_MCP_PROVIDER_SESSION_TOOLS: McpProviderSessionTools = {
  servers: [],
  disabledSkills: [],
  fingerprint: "",
};

/** Where an agent runs and what it would pass to a command server it starts itself. T3 adds the thread. */
export interface McpCommandHost {
  readonly agent: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
}

export interface McpProviderSessionConfig {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly subagent?: boolean;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  /** Omit preview_* instructions when the user withholds agent browser access. */
  readonly browserToolsAvailable: boolean;
  readonly capabilities?: ReadonlySet<string>;
  readonly agentDeviceEnvironment?: Readonly<Record<string, string>>;
  /** True while a delegated task, or a pull request watch the current goal asked for, will wake this thread. */
  readonly hasPendingWake?: Effect.Effect<boolean>;
  /**
   * Set when the environment's managed Cua Driver is running for this session.
   * Adapters attach it as a stdio MCP server named `cua-driver` and add the
   * computer use instructions; a provider without an MCP client ignores it.
   */
  readonly cuaDriver?: CuaDriverMcpConfiguration;
  /**
   * Set when browser tab access is on: Chrome DevTools MCP attached to the
   * user's running Chromium browser. Adapters attach it beside `cua-driver`.
   */
  readonly browserTabs?: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env: Readonly<Record<string, string>>;
    readonly browserName: string;
  };
  /** Recheck gateway routes before deciding whether a live process can serve this turn. */
  readonly refreshGatewayTools?: (
    thread: OrchestrationV2AppThread,
  ) => Effect.Effect<McpProviderSessionConfig | undefined>;
  /** Set while T3 can start command servers itself; see `withCommandsOnFirstUse`. */
  readonly relayCommands?: (
    session: McpProviderSessionConfig,
    host: McpCommandHost,
  ) => Effect.Effect<McpProviderSessionConfig>;
  /** The user's servers and skill switches; absent means none. */
  readonly tools?: McpProviderSessionTools;
  readonly mcpProject?:
    | {
        readonly id: ProjectId;
        readonly servers: ReadonlySet<string>;
        readonly toolOverrides?: ThreadToolOverrides | undefined;
      }
    | undefined;
  /**
   * MCP gateway: whether T3 must sign this routed server in again before it can serve it.
   * Only then should Settings offer sign-in for a failed startup.
   */
  readonly gatewaySignInRequired?: (server: string) => Effect.Effect<boolean>;
}

/** Server name every provider sees for browser tab access. */
export const BROWSER_TABS_MCP_SERVER_NAME = "chrome-devtools";

/** Prompt text for a session with browser tab access. */
export const browserTabsInstructions = (browserName: string) =>
  `<browser_tabs>
The chrome-devtools MCP server is attached to the user's own ${browserName}, with their open tabs and signed-in sessions. Use it only when the user asks you to work in their browser or the task needs their existing sign-ins. For other web work, use T3 Code’s preview tools. The browser asks the user to allow each connection; if it cannot connect, ask them to turn on remote debugging in the browser's inspect page.
</browser_tabs>`;

/** The local stdio servers a session attaches, Cua Driver and browser tabs, as name-command pairs. */
function localStdioServers(config: McpProviderSessionConfig | undefined) {
  const servers: Array<{
    readonly name: string;
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env: Readonly<Record<string, string>>;
  }> = [];
  if (config?.cuaDriver) {
    servers.push({
      name: CUA_MCP_SERVER_NAME,
      command: config.cuaDriver.command,
      args: config.cuaDriver.args,
      env: cuaEnvironment(config.cuaDriver),
    });
  }
  if (config?.browserTabs)
    servers.push({ name: BROWSER_TABS_MCP_SERVER_NAME, ...config.browserTabs });
  return servers;
}

/** Server name every provider sees for the managed Cua Driver. */
export const CUA_MCP_SERVER_NAME = "cua-driver";

const cuaEnvironment = (descriptor: CuaDriverMcpConfiguration) =>
  Object.fromEntries(descriptor.environment.map(({ name, value }) => [name, value]));

/** Claude and Cursor SDK `mcpServers` entries for the session's local servers, keyed by name. */
export function localStdioMcpServers(config: McpProviderSessionConfig | undefined) {
  return Object.fromEntries(
    localStdioServers(config).map((server) => [
      server.name,
      {
        type: "stdio" as const,
        command: server.command,
        args: [...server.args],
        env: { ...server.env },
      },
    ]),
  );
}

/** ACP stdio `mcpServers` entries for the session's local servers. */
export function localAcpMcpServers(config: McpProviderSessionConfig | undefined) {
  return localStdioServers(config).map((server) => ({
    name: server.name,
    command: server.command,
    args: [...server.args],
    env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
  }));
}

/** OpenCode `local` MCP config for the session's Cua Driver. */
export function cuaOpenCodeMcpConfig(descriptor: CuaDriverMcpConfiguration) {
  return {
    type: "local" as const,
    command: [descriptor.command, ...descriptor.args],
    environment: cuaEnvironment(descriptor),
  };
}

export function withAgentDeviceEnvironment(
  base: NodeJS.ProcessEnv,
  config: Pick<McpProviderSessionConfig, "agentDeviceEnvironment"> | undefined,
): NodeJS.ProcessEnv {
  const extra = config?.agentDeviceEnvironment;
  if (!extra) return base;
  const separator = extra.PATH_SEPARATOR ?? ":";
  const basePath = base.PATH ?? base.Path;
  const { PATH: shimDir, PATH_SEPARATOR: _separator, ...rest } = extra;
  return {
    ...base,
    ...rest,
    ...(shimDir ? { PATH: basePath ? `${shimDir}${separator}${basePath}` : shimDir } : {}),
  };
}

/**
 * The session to give an agent: its command servers become T3 addresses that start the command on
 * the first call. Read other things, such as which servers the user added, from the original.
 */
export const withCommandsOnFirstUse = (
  session: McpProviderSessionConfig | undefined,
  host: McpCommandHost,
): Effect.Effect<McpProviderSessionConfig | undefined> =>
  session?.relayCommands?.(session, host) ?? Effect.succeed(session);
