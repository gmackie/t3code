import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/**
 * MCP servers and skill switches that T3 applies to every provider session.
 *
 * T3 routes these servers through the thread's built-in MCP portal and
 * never writes a provider's own config files. Servers a provider
 * already loads from its own config keep working untouched.
 */

/**
 * Lowercase letters, digits, `-` and `_`, starting with a letter: the subset
 * every provider accepts as a server key and tool prefix (Claude names tools
 * `mcp__<server>__<tool>`, OpenCode `<server>_<tool>`).
 */
const MCP_SERVER_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/;
const MCP_SERVER_NAME_MAX_CHARS = 48;
/** T3's own server, which every session already gets. */
const T3_MCP_SERVER_NAME = "t3-code";
/** Keep legacy aliases reserved for providers restoring a saved session. */
const RESERVED_MCP_SERVER_NAMES: ReadonlySet<string> = new Set([
  T3_MCP_SERVER_NAME,
  "t3code-gmacko",
  "t3-code-direct",
]);

export const McpServerName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(MCP_SERVER_NAME_MAX_CHARS),
  Schema.isPattern(MCP_SERVER_NAME_PATTERN),
  Schema.makeFilter((name: string) =>
    RESERVED_MCP_SERVER_NAMES.has(name) ? `"${name}" is reserved for T3 Code.` : true,
  ),
);
export type McpServerName = typeof McpServerName.Type;

/**
 * An environment variable or HTTP header. A `sensitive` value moves to the secret store;
 * clients see it empty with `valueRedacted`, and sending that back keeps it. After a rename
 * the client sends `storedAs`, the names it was saved under, so the save moves the secret.
 */
export const McpServerVariable = Schema.Struct({
  name: TrimmedNonEmptyString,
  value: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  sensitive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Label and help shown where the value is filled in, e.g. a plugin's install form. */
  title: Schema.optionalKey(TrimmedNonEmptyString),
  description: Schema.optionalKey(Schema.String),
  valueRedacted: Schema.optionalKey(Schema.Boolean),
  storedAs: Schema.optionalKey(
    Schema.Struct({ server: TrimmedNonEmptyString, variable: TrimmedNonEmptyString }),
  ),
});
export type McpServerVariable = typeof McpServerVariable.Type;

export const McpStdioTransport = Schema.Struct({
  type: Schema.Literal("stdio"),
  command: TrimmedNonEmptyString,
  args: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  env: Schema.Array(McpServerVariable).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type McpStdioTransport = typeof McpStdioTransport.Type;

/**
 * Sign in to an http server with OAuth. T3 runs discovery, client registration
 * and refresh, keeps the tokens in its secret store, and reaches the server for
 * agents through its own proxy so no provider ever holds the token. `clientId`
 * is for servers without dynamic client registration.
 */
export const McpOAuthSettings = Schema.Struct({
  type: Schema.Literal("oauth"),
  scopes: Schema.Array(TrimmedNonEmptyString).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  clientId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type McpOAuthSettings = typeof McpOAuthSettings.Type;

/**
 * A client the user registered with the server's OAuth provider, for servers such as Google's
 * that don't let a client register itself. Its secret is kept like a variable's value.
 */
export const McpServerOAuth = Schema.Struct({
  clientId: TrimmedNonEmptyString,
  /**
   * The authorization server this client belongs to. Without it, a client with a secret signs in
   * only at the MCP server's own origin, so a discovery document can't send the secret elsewhere.
   */
  issuer: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * The token endpoint, when it isn't on the issuer's origin. A client secret set here goes only
   * to the issuer's origin or to this exact address.
   */
  tokenEndpoint: Schema.optionalKey(TrimmedNonEmptyString),
  clientSecret: Schema.optionalKey(
    Schema.Struct({
      value: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
      sensitive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
      valueRedacted: Schema.optionalKey(Schema.Boolean),
      /** The server it was saved under, after a rename. */
      storedAs: Schema.optionalKey(Schema.Struct({ server: TrimmedNonEmptyString })),
    }),
  ),
});
export type McpServerOAuth = typeof McpServerOAuth.Type;

export const McpHttpTransport = Schema.Struct({
  type: Schema.Literal("http"),
  url: TrimmedNonEmptyString,
  headers: Schema.Array(McpServerVariable).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  auth: Schema.optionalKey(McpOAuthSettings),
  oauth: Schema.optionalKey(McpServerOAuth),
});
export type McpHttpTransport = typeof McpHttpTransport.Type;

export const McpServerTransport = Schema.Union([McpStdioTransport, McpHttpTransport]);
export type McpServerTransport = typeof McpServerTransport.Type;

/** Marks a Tools entry a plugin installed: users can switch it off, but only the plugin changes it. */
export const McpServerPluginOwner = Schema.Struct({
  id: TrimmedNonEmptyString,
  displayName: TrimmedNonEmptyString,
});
export type McpServerPluginOwner = typeof McpServerPluginOwner.Type;

export const McpServerConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  transport: McpServerTransport,
  plugin: Schema.optionalKey(McpServerPluginOwner),
});
export type McpServerConfig = typeof McpServerConfig.Type;

/**
 * One server in a project's overrides. With a transport it adds a server to
 * the project, or replaces the environment's server of the same name. Without
 * one it only switches the inherited server on or off for the project.
 */
export const McpServerProjectOverride = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  transport: Schema.optionalKey(McpServerTransport),
  /** Whether the project's own command server starts with every session. Unset follows `eagerMcpServers`. */
  eager: Schema.optionalKey(Schema.Boolean),
});
export type McpServerProjectOverride = typeof McpServerProjectOverride.Type;

export const McpServers = Schema.Record(McpServerName, McpServerConfig);
export type McpServers = typeof McpServers.Type;

export const McpServerProjectOverrides = Schema.Record(McpServerName, McpServerProjectOverride);
export type McpServerProjectOverrides = typeof McpServerProjectOverrides.Type;

/**
 * Skills switched off on the environment, by the name agents invoke them
 * with. A name rather than a path: the same skill is reached through several
 * folders (symlinked into each provider's directory, or a worktree's copy of
 * the repo), and a provider only ever sees one of them.
 */
export const DisabledSkills = ForwardCompatibleArray(TrimmedNonEmptyString);
export type DisabledSkills = typeof DisabledSkills.Type;

/**
 * A project's per-skill switches, keyed by skill name. `true` turns a skill
 * off for the project; `false` turns one the environment disabled back on.
 * An absent name inherits.
 */
export const DisabledSkillsProjectOverride = Schema.Record(TrimmedNonEmptyString, Schema.Boolean);
export type DisabledSkillsProjectOverride = typeof DisabledSkillsProjectOverride.Type;

/**
 * A thread's own switches, by name. `true` turns a server or skill on for the
 * thread even where settings have it off; `false` turns it off. An absent
 * name follows settings, and a name this environment doesn't define is
 * skipped: a thread switches servers, it never defines one.
 */
export const ThreadToolOverrides = Schema.Struct({
  mcpServers: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, Schema.Boolean)),
  skills: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, Schema.Boolean)),
});
export type ThreadToolOverrides = typeof ThreadToolOverrides.Type;

/** An MCP server as a provider session receives it: secrets materialized, enabled only. */
export interface ResolvedMcpServer {
  readonly name: McpServerName;
  readonly transport: McpServerTransport;
  /** A command server that starts with every session, not on first use. */
  readonly eager?: boolean;
}

/** Variables as a provider needs them; a redacted value that never materialized is dropped. */
export function mcpServerVariableRecord(
  variables: ReadonlyArray<McpServerVariable>,
): Record<string, string> {
  const record: Record<string, string> = {};
  for (const variable of variables) {
    if (variable.valueRedacted === true && variable.value.length === 0) continue;
    record[variable.name] = variable.value;
  }
  return record;
}

export const isValidMcpServerName: (name: unknown) => name is McpServerName =
  Schema.is(McpServerName);

/** What a row shows for a server: its command line or URL, never a secret. */
export function mcpServerTransportSummary(transport: McpServerTransport): string {
  return transport.type === "stdio"
    ? [transport.command, ...transport.args].join(" ")
    : transport.url;
}

// ── Listing ──────────────────────────────────────────────────────────

export const AgentToolsListInput = Schema.Struct({
  /** Report what this thread's sessions get, its overrides included. */
  threadId: Schema.optional(ThreadId),
  /** Without a thread: what a new thread in this project gets. */
  projectId: Schema.optional(ProjectId),
});
export type AgentToolsListInput = typeof AgentToolsListInput.Type;

export const AgentToolsMcpServer = Schema.Struct({
  name: McpServerName,
  /** Its command line or URL, never a secret. */
  summary: Schema.String,
  definedBy: Schema.Literals(["settings", "project"]),
  /** On before the thread's overrides apply. */
  settingsEnabled: Schema.Boolean,
  /** On for the thread's sessions. */
  enabled: Schema.Boolean,
});
export type AgentToolsMcpServer = typeof AgentToolsMcpServer.Type;

export const AgentToolsSkill = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  /** The provider instances whose agents can load it. */
  providers: Schema.Array(ProviderInstanceId),
  settingsEnabled: Schema.Boolean,
  enabled: Schema.Boolean,
});
export type AgentToolsSkill = typeof AgentToolsSkill.Type;

export const AgentToolsList = Schema.Struct({
  mcpServers: Schema.Array(AgentToolsMcpServer),
  skills: Schema.Array(AgentToolsSkill),
});
export type AgentToolsList = typeof AgentToolsList.Type;

export class AgentToolsListError extends Schema.TaggedError<AgentToolsListError>()(
  "AgentToolsListError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/**
 * Where an OAuth server's sign-in stands in this environment. Tokens are per
 * server name and URL, so a project override pointing elsewhere signs in on
 * its own. `needs-auth` means a stored sign-in stopped refreshing.
 */
export const McpOAuthStatus = Schema.Union([
  Schema.Struct({ status: Schema.Literal("signed-out") }),
  Schema.Struct({
    status: Schema.Literal("connected"),
    /** Epoch milliseconds the access token expires, when the server says. */
    expiresAt: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({ status: Schema.Literal("needs-auth") }),
]);
export type McpOAuthStatus = typeof McpOAuthStatus.Type;

export const McpOAuthStatusInput = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
});
export type McpOAuthStatusInput = typeof McpOAuthStatusInput.Type;

/** Statuses for every OAuth server in the effective settings, by name. */
export const McpOAuthStatusResult = Schema.Record(McpServerName, McpOAuthStatus);
export type McpOAuthStatusResult = typeof McpOAuthStatusResult.Type;

const portalId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const portalGrantId = Schema.String.check(Schema.isPattern(/^[^\s\p{Cc}]{1,256}$/u));
const portalTool = Schema.String.check(Schema.isPattern(/^[\w.-]{1,128}$/u));
const portalTools = Schema.Array(portalTool).check(Schema.isMaxLength(200));
const portalField = TrimmedNonEmptyString.check(Schema.isMaxLength(512));
const portalEntry = { id: portalId, label: portalField, enabled: Schema.Boolean };
/** The version of a tool the person was shown. The portal leaves a tool off if it differs. */
const portalDigest = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const portalDigests = Schema.Record(portalTool, portalDigest).check(Schema.isMaxProperties(200));

/** One tool on one portal connection, turned on or off. */
export const GmackoPortalToolChange = Schema.Struct({
  id: portalId,
  tool: portalTool,
  enabled: Schema.Boolean,
  digest: Schema.optionalKey(portalDigest),
});
export type GmackoPortalToolChange = typeof GmackoPortalToolChange.Type;

/** One portal connection turned on or off. */
export const GmackoPortalConnectionChange = Schema.Struct({
  id: portalId,
  enabled: Schema.Boolean,
  /** When turning on with reads only, the reads the person was shown. */
  digests: Schema.optionalKey(portalDigests),
});
export type GmackoPortalConnectionChange = typeof GmackoPortalConnectionChange.Type;

export const GmackoPortalInput = Schema.Union([
  Schema.Struct({ endpoint: portalField, action: Schema.Literal("status") }),
  Schema.Struct({
    endpoint: portalField,
    action: Schema.Literal("connection"),
    ...GmackoPortalConnectionChange.fields,
    /** Turn on every reviewed tool the person has not paused, instead of starting with reads. */
    allTools: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    endpoint: portalField,
    action: Schema.Literal("environment"),
    id: portalId,
    enabled: Schema.Boolean,
  }),
  Schema.Struct({
    endpoint: portalField,
    action: Schema.Literal("tool"),
    ...GmackoPortalToolChange.fields,
  }),
  Schema.Struct({ endpoint: portalField, action: Schema.Literal("revoke"), id: portalGrantId }),
]);
export type GmackoPortalInput = typeof GmackoPortalInput.Type;

export const GmackoPortalConnection = Schema.Struct({
  ...portalEntry,
  tools: portalTools,
  /** Managers see all reviewed tools, including paused ones. Others see only eligible tools. */
  pausedTools: Schema.optionalKey(portalTools),
  /** Off until the person turns them on: never turned on, or changed since they were. */
  newTools: Schema.optionalKey(portalTools),
  changedTools: Schema.optionalKey(portalTools),
  digests: Schema.optionalKey(portalDigests),
  /** Gatekeeper policy can limit availability even for tools the user has enabled. */
  eligibleTools: Schema.optionalKey(portalTools),
  effects: Schema.optionalKey(
    Schema.Record(portalTool, Schema.Literals(["read", "write", "destructive"])).check(
      Schema.isMaxProperties(200),
    ),
  ),
});
export type GmackoPortalConnection = typeof GmackoPortalConnection.Type;
export const GmackoPortalConnections = Schema.Array(GmackoPortalConnection).check(
  Schema.isMaxLength(128),
);

export const GmackoPortalStatus = Schema.Struct({
  endpoint: portalField,
  connections: GmackoPortalConnections,
  environments: Schema.Array(Schema.Struct(portalEntry)).check(Schema.isMaxLength(128)),
  grants: Schema.Array(
    Schema.Struct({
      id: portalGrantId,
      clientId: portalField,
      revoked: Schema.Boolean,
    }),
  ).check(Schema.isMaxLength(100)),
  activity: Schema.Array(
    Schema.Struct({
      at: portalField,
      action: portalField,
      target: portalField,
      outcome: portalField,
    }),
  ).check(Schema.isMaxLength(100)),
  gatekeeper: Schema.optionalKey(
    Schema.Struct({
      connected: Schema.Boolean,
      reconnect: Schema.optionalKey(Schema.Boolean),
      reviewRequired: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  canManageConnections: Schema.Boolean,
  canEnableConnections: Schema.optionalKey(Schema.Boolean),
  canManageTools: Schema.optionalKey(Schema.Boolean),
  canManageEnvironments: Schema.Boolean,
  canRevoke: Schema.Boolean,
});
export type GmackoPortalStatus = typeof GmackoPortalStatus.Type;

export const McpOAuthServerInput = Schema.Struct({
  server: McpServerName,
  projectId: Schema.optionalKey(ProjectId),
});
export type McpOAuthServerInput = typeof McpOAuthServerInput.Type;

export const McpOAuthSignInInput = Schema.Struct({
  server: McpServerName,
  projectId: Schema.optionalKey(ProjectId),
  /**
   * The origin the client reaches this server at. The provider redirects the
   * browser there, so it must be one the user's browser can open.
   */
  callbackOrigin: TrimmedNonEmptyString,
});
export type McpOAuthSignInInput = typeof McpOAuthSignInInput.Type;

/** A sign-in streams `authorize` once, then `connected` when the provider approves. */
export const McpOAuthSignInEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("authorize"),
    authorizationUrl: TrimmedNonEmptyString,
    /** RFC 8628 human verification code. The polling credential stays on the server. */
    userCode: Schema.optionalKey(TrimmedNonEmptyString),
  }),
  Schema.Struct({ type: Schema.Literal("connected") }),
]);
export type McpOAuthSignInEvent = typeof McpOAuthSignInEvent.Type;

export class McpOAuthError extends Schema.TaggedError<McpOAuthError>()("McpOAuthError", {
  server: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

// ── Servers agents configure themselves ─────────────────────────────

/** Where an agent's own config names a server. */
export const AgentMcpServerSource = Schema.Struct({
  /** The agent, as the user knows it: "Claude", "Codex", "Grok Build". */
  agent: Schema.String,
  /** The provider driver that runs that agent, for its icon. */
  driver: ProviderDriverKind,
  /** The config file, with the home folder written as `~`. */
  file: Schema.String,
  /** The folder of the one project the agent loads it in. */
  project: Schema.optionalKey(Schema.String),
  /** Switched off in that agent's config. */
  disabled: Schema.optionalKey(Schema.Boolean),
});
export type AgentMcpServerSource = typeof AgentMcpServerSource.Type;

/**
 * A server an agent loads from its own config, as T3 would save it. Written environment and
 * header values stay behind: they are left empty and sensitive for the user to enter, while
 * `${NAME}` references come along as they are.
 */
export const AgentMcpServer = Schema.Struct({
  /** The agent's name for it, which T3 may not accept as is. */
  name: Schema.String,
  /** Absent when T3 can't run it: `sse` servers predate the HTTP transport T3 speaks. */
  transport: Schema.optionalKey(McpServerTransport),
  unsupported: Schema.optionalKey(Schema.Literal("sse")),
  /** Variables and headers whose written values the user enters again. */
  valuesToEnter: Schema.Array(Schema.String),
  /** Settings T3 keeps no place for, such as a working folder or timeouts. */
  dropped: Schema.Array(Schema.String),
  sources: Schema.Array(AgentMcpServerSource),
  /** Its icon as a small data URL: the one it advertises, else its site's favicon. */
  icon: Schema.optionalKey(Schema.String),
});
export type AgentMcpServer = typeof AgentMcpServer.Type;

export const AgentMcpServers = Schema.Struct({ servers: Schema.Array(AgentMcpServer) });
export type AgentMcpServers = typeof AgentMcpServers.Type;

const mcpServerNameBase = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .replace(/-+$/, "")
    .slice(0, MCP_SERVER_NAME_MAX_CHARS) || "server";

const numberedMcpServerName = (base: string, suffix: number) =>
  `${base.slice(0, MCP_SERVER_NAME_MAX_CHARS - String(suffix).length - 1)}-${suffix}`;

/** A name T3 accepts for a server an agent named `name`, unused among `taken`. */
export function suggestMcpServerName(name: string, taken: ReadonlySet<string>): string {
  const base = mcpServerNameBase(name);
  const free = (candidate: string) =>
    !taken.has(candidate) && !RESERVED_MCP_SERVER_NAMES.has(candidate);
  if (free(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = numberedMcpServerName(base, suffix);
    if (free(candidate)) return candidate;
  }
}

/** Whether `suggestMcpServerName` can pick `candidate` for a server an agent named `name`. */
export function isSuggestedMcpServerName(name: string, candidate: string): boolean {
  if (RESERVED_MCP_SERVER_NAMES.has(candidate)) return false;
  const base = mcpServerNameBase(name);
  const suffix = Number(/-(\d+)$/.exec(candidate)?.[1]);
  return candidate === base || (suffix >= 2 && candidate === numberedMcpServerName(base, suffix));
}
