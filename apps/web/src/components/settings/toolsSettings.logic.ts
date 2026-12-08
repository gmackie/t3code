import { m } from "~/i18n/messages";
import { msg } from "gt-react";
import {
  isValidMcpServerName,
  type McpOAuthSettings,
  type McpServerConfig,
  type McpServerProjectOverride,
  type McpServerTransport,
  type McpServerVariable,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderSkill,
  suggestMcpServerName,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type McpGatewayServer,
} from "@t3tools/contracts";
import {
  resolveProviderSkillSourceKind,
  resolveProviderSkillsForCwd,
} from "@t3tools/client-runtime/providerSkills";

export type ToolsTab = "skills" | "mcp";

export function validateToolsSearch(raw: Record<string, unknown>): { tab?: ToolsTab } {
  return raw.tab === "mcp" || raw.tab === "skills" ? { tab: raw.tab } : {};
}

/** Where a skill lives, the groups the Skills tab shows in order. */
export type SkillGroupKind = "project" | "personal" | "plugin" | "system";

export const SKILL_GROUP_LABELS: Readonly<Record<SkillGroupKind, string>> = {
  project: "Repository",
  personal: "Personal",
  plugin: "Plugins",
  system: "Built in",
};

export interface SkillProviderRef {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly displayName: string;
}

/**
 * One row of the Skills tab: every provider instance that loads a skill of
 * this name, merged. Skills are switched by name, so two folders holding a
 * skill of the same name are one row; their paths are listed as copies.
 */
export interface SkillRow {
  readonly name: string;
  readonly description: string | undefined;
  readonly group: SkillGroupKind;
  readonly paths: ReadonlyArray<string>;
  readonly providers: ReadonlyArray<SkillProviderRef>;
  /** Off in the provider's own settings (e.g. Claude's `skillOverrides`). */
  readonly disabledByProvider: boolean;
}

function skillGroup(skill: ServerProviderSkill): SkillGroupKind {
  switch (resolveProviderSkillSourceKind(skill)) {
    case "project":
    case "repo":
      return "project";
    case "personal":
      return "personal";
    case "app":
      return "plugin";
    case "system":
    case "other":
      // Some providers report plugin skills with no scope; their folder is the
      // only sign. A repository folder named `plugins` already has a scope.
      return skill.scope?.trim().toLowerCase() === "plugin" ||
        skill.path.replaceAll("\\", "/").includes("/plugins/")
        ? "plugin"
        : "system";
  }
}

const GROUP_ORDER: ReadonlyArray<SkillGroupKind> = ["project", "personal", "plugin", "system"];

const isFilePath = (path: string) => path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);

/**
 * Skills every enabled provider discovers for the checkout at `cwd` (each provider's
 * launch directory until its `cwd` snapshot arrives). A skill any provider reaches from
 * a project folder is a project skill: the group follows the most specific location.
 */
export function collectSkillRows(
  providers: ReadonlyArray<ServerProvider>,
  cwd: string | null,
): ReadonlyArray<SkillRow> {
  const rows = new Map<
    string,
    {
      name: string;
      description: string | undefined;
      group: SkillGroupKind;
      paths: Set<string>;
      providers: Map<ProviderInstanceId, SkillProviderRef>;
      disabledByProvider: boolean;
    }
  >();
  for (const provider of providers) {
    if (!provider.enabled) continue;
    const skills = cwd === null ? provider.skills : resolveProviderSkillsForCwd(provider, cwd);
    for (const skill of skills) {
      const key = skill.name.trim().toLowerCase();
      if (key.length === 0) continue;
      const group = skillGroup(skill);
      const ref: SkillProviderRef = {
        instanceId: provider.instanceId,
        driver: provider.driver,
        displayName: provider.displayName ?? provider.instanceId,
      };
      // Pi reports a synthetic `pi:skill:<name>` id instead of a file.
      const path = isFilePath(skill.path) ? skill.path : null;
      const existing = rows.get(key);
      if (existing === undefined) {
        rows.set(key, {
          name: skill.name.trim(),
          description: skill.description ?? skill.shortDescription,
          group,
          paths: new Set(path === null ? [] : [path]),
          providers: new Map([[provider.instanceId, ref]]),
          disabledByProvider: !skill.enabled,
        });
        continue;
      }
      if (GROUP_ORDER.indexOf(group) < GROUP_ORDER.indexOf(existing.group)) existing.group = group;
      existing.description ??= skill.description ?? skill.shortDescription;
      if (path !== null) existing.paths.add(path);
      existing.providers.set(provider.instanceId, ref);
      // Off only when every provider that has it turned it off itself.
      existing.disabledByProvider &&= !skill.enabled;
    }
  }
  return [...rows.values()]
    .map((row) => ({
      name: row.name,
      description: row.description,
      group: row.group,
      paths: [...row.paths].toSorted(),
      providers: [...row.providers.values()].toSorted((left, right) =>
        left.displayName.localeCompare(right.displayName),
      ),
      disabledByProvider: row.disabledByProvider,
    }))
    .toSorted(
      (left, right) =>
        GROUP_ORDER.indexOf(left.group) - GROUP_ORDER.indexOf(right.group) ||
        left.name.localeCompare(right.name),
    );
}

export function groupSkillRows(
  rows: ReadonlyArray<SkillRow>,
): ReadonlyArray<{ readonly group: SkillGroupKind; readonly rows: ReadonlyArray<SkillRow> }> {
  return GROUP_ORDER.flatMap((group) => {
    const groupRows = rows.filter((row) => row.group === group);
    return groupRows.length === 0 ? [] : [{ group, rows: groupRows }];
  });
}

export function filterSkillRows(rows: ReadonlyArray<SkillRow>, query: string) {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return rows;
  return rows.filter(
    (row) =>
      row.name.toLowerCase().includes(needle) ||
      (row.description?.toLowerCase().includes(needle) ?? false),
  );
}

/** Whether `providers` covers only some of the enabled instances, so the row should name them. */
export function skillReachesSomeProviders(row: SkillRow, enabledProviderCount: number): boolean {
  return row.providers.length < enabledProviderCount;
}

/** The environment's list with one skill switched. Sorted so equal lists compare equal. */
export function withSkillDisabled(
  disabledSkills: ReadonlyArray<string>,
  name: string,
  disabled: boolean,
): ReadonlyArray<string> {
  const next = new Set(
    disabledSkills.filter((entry) => entry.toLowerCase() !== name.toLowerCase()),
  );
  if (disabled) next.add(name);
  return [...next].toSorted();
}

export function isSkillDisabled(disabledSkills: ReadonlyArray<string>, name: string): boolean {
  const lowered = name.toLowerCase();
  return disabledSkills.some((entry) => entry.toLowerCase() === lowered);
}

// ── MCP servers ────────────────────────────────────────────────────

/** Where a server in the effective list comes from at the current scope. */
export type McpServerOrigin =
  /** Defined on the environment; at project scope, inherited unchanged. */
  | "environment"
  /** Added by the project, or replacing the environment's server of that name. */
  | "project"
  /** The environment's server, switched on or off for the project. */
  | "project-switch";

export interface McpServerRow {
  readonly name: string;
  readonly config: McpServerConfig;
  readonly origin: McpServerOrigin;
  /** The project replaces an environment server of the same name. */
  readonly replacesEnvironment: boolean;
}

export function listMcpServerRows(input: {
  readonly environment: Readonly<Record<string, McpServerConfig>>;
  readonly project: Readonly<Record<string, McpServerProjectOverride>> | null;
}): ReadonlyArray<McpServerRow> {
  const rows = new Map<string, McpServerRow>();
  for (const [name, config] of Object.entries(input.environment)) {
    rows.set(name, { name, config, origin: "environment", replacesEnvironment: false });
  }
  for (const [name, entry] of Object.entries(input.project ?? {})) {
    const inherited = Object.hasOwn(input.environment, name) ? input.environment[name] : undefined;
    if (entry.transport !== undefined) {
      rows.set(name, {
        name,
        config: { enabled: entry.enabled, transport: entry.transport },
        origin: "project",
        replacesEnvironment: inherited !== undefined,
      });
    } else if (inherited !== undefined) {
      rows.set(name, {
        name,
        config: { ...inherited, enabled: entry.enabled },
        origin: "project-switch",
        replacesEnvironment: false,
      });
    }
  }
  return [...rows.values()].toSorted((left, right) => left.name.localeCompare(right.name));
}

// ── Server editor draft ────────────────────────────────────────────

export interface McpVariableDraft {
  readonly id: string;
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
  /** A stored secret the user has not replaced. */
  readonly stored: boolean;
  /** The variable name its stored secret was saved under, kept through renames and toggles. */
  readonly storedName?: string;
}

export interface McpServerDraft {
  readonly name: string;
  readonly type: McpServerTransport["type"];
  readonly command: string;
  readonly args: string;
  readonly url: string;
  readonly env: ReadonlyArray<McpVariableDraft>;
  readonly headers: ReadonlyArray<McpVariableDraft>;
  /** http only: T3 signs in with OAuth and holds the token. */
  readonly oauth: boolean;
  /** Space-separated; empty asks for what the server advertises. */
  readonly oauthScopes: string;
  readonly oauthClientId: string;
}

let variableDraftId = 0;
export const nextMcpVariableDraftId = () => `mcp-var-${variableDraftId++}`;

const variableDrafts = (variables: ReadonlyArray<McpServerVariable>) =>
  variables.map((variable) => ({
    id: nextMcpVariableDraftId(),
    name: variable.name,
    value: variable.valueRedacted ? "" : variable.value,
    sensitive: variable.sensitive,
    stored: variable.valueRedacted === true,
    ...(variable.valueRedacted ? { storedName: variable.name } : {}),
  }));

export const EMPTY_MCP_SERVER_DRAFT: McpServerDraft = {
  name: "",
  type: "stdio",
  command: "",
  args: "",
  url: "",
  env: [],
  headers: [],
  oauth: false,
  oauthScopes: "",
  oauthClientId: "",
};

export function mcpServerDraftFrom(name: string, config: McpServerConfig): McpServerDraft {
  const transport = config.transport;
  return transport.type === "stdio"
    ? {
        ...EMPTY_MCP_SERVER_DRAFT,
        name,
        type: "stdio",
        command: transport.command,
        args: formatArgs(transport.args),
        env: variableDrafts(transport.env),
      }
    : {
        ...EMPTY_MCP_SERVER_DRAFT,
        name,
        type: "http",
        url: transport.url,
        headers: variableDrafts(transport.headers),
        oauth: transport.auth !== undefined,
        oauthScopes: transport.auth?.scopes.join(" ") ?? "",
        oauthClientId: transport.auth?.clientId ?? "",
      };
}

/** Arguments on one line; an argument with whitespace or quotes is double-quoted. */
function formatArgs(args: ReadonlyArray<string>): string {
  return args
    .map((arg) =>
      arg.length === 0 || /[\s"'\\]/.test(arg) ? `"${arg.replaceAll(/(["\\])/g, "\\$1")}"` : arg,
    )
    .join(" ");
}

/** Split an argument line on whitespace, honoring single and double quotes. */
function parseArgs(line: string): ReadonlyArray<string> {
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    if (quote !== null) {
      if (char === quote) quote = null;
      else if (char === "\\" && quote === '"' && index + 1 < line.length) current += line[++index];
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) args.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (started) args.push(current);
  return args;
}

/**
 * A stored secret the user did not replace goes back redacted. When the server
 * or the variable was renamed, `storedAs` tells the server where the secret was
 * saved so it moves with the rename.
 */
function variablesFromDrafts(
  drafts: ReadonlyArray<McpVariableDraft>,
  server: { readonly name: string; readonly storedName: string | null },
): McpServerVariable[] {
  return drafts.flatMap((draft) => {
    const name = draft.name.trim();
    if (name.length === 0) return [];
    if (draft.sensitive && draft.stored && draft.value.length === 0) {
      const storedName = draft.storedName ?? name;
      const renamed = server.storedName !== null && server.storedName !== server.name;
      return [
        {
          name,
          value: "",
          sensitive: true,
          valueRedacted: true,
          ...(renamed || storedName !== name
            ? { storedAs: { server: server.storedName ?? server.name, variable: storedName } }
            : {}),
        },
      ];
    }
    return [{ name, value: draft.value, sensitive: draft.sensitive }];
  });
}

/**
 * A project's servers with its on/off switch for `name` removed, or null when there is
 * none. A server the project defines itself is kept: a bulk reset may reach it by name.
 */
export function withoutProjectServerSwitch(
  servers: Readonly<Record<string, McpServerProjectOverride>>,
  name: string,
): Record<string, McpServerProjectOverride> | null {
  const entry = Object.hasOwn(servers, name) ? servers[name] : undefined;
  if (entry === undefined || entry.transport !== undefined) return null;
  const { [name]: _switch, ...rest } = servers;
  return rest;
}

export function mcpServerForTarget(
  edited: McpServerConfig,
  initial: McpServerTransport | undefined,
  target: McpServerProjectOverride | undefined,
  renamedFrom?: string,
  destination?: {
    readonly name: string;
    readonly previousName?: string;
    readonly servers: Readonly<Record<string, McpServerProjectOverride>>;
  },
): McpServerConfig {
  if (
    destination &&
    destination.name !== destination.previousName &&
    destination.servers[destination.name]?.transport !== undefined
  ) {
    throw new Error("A server with this name already exists.");
  }
  const transport = mcpServerTransportForTarget(
    edited.transport,
    initial,
    target?.transport,
    renamedFrom,
  );
  return initial && target ? { ...target, transport } : { ...edited, transport };
}

// Keep destination credentials when the shared edit only changed the command or URL.
export function mcpServerTransportForTarget(
  edited: McpServerTransport,
  initial: McpServerTransport | undefined,
  target: McpServerTransport | undefined,
  renamedFrom?: string,
): McpServerTransport {
  if (initial && target && initial.type !== target.type) {
    throw new Error("Transports differ across environments. Edit this server in each environment.");
  }
  if (!initial || !target || initial.type !== edited.type || target.type !== edited.type)
    return edited;
  const variables = (transport: McpServerTransport) =>
    transport.type === "stdio" ? transport.env : transport.headers;
  const original = variables(initial);
  const next = variables(edited);
  const local = variables(target);
  const unchanged =
    next.length === original.length &&
    next.every((variable, index) => {
      const before = original[index]!;
      return (
        variable.name === before.name &&
        variable.value === before.value &&
        variable.sensitive === before.sensitive &&
        Boolean(variable.valueRedacted) === Boolean(before.valueRedacted)
      );
    });
  let mapped: ReadonlyArray<McpServerVariable>;
  if (unchanged) {
    const sourceServer =
      renamedFrom ?? next.find((variable) => variable.storedAs)?.storedAs?.server;
    mapped = local.map((variable) => ({
      ...variable,
      ...(sourceServer && variable.valueRedacted
        ? {
            storedAs: { server: sourceServer, variable: variable.name },
          }
        : {}),
    }));
  } else {
    if (
      original.length !== local.length ||
      original.some((variable, index) => variable.name !== local[index]?.name)
    ) {
      throw new Error(
        "Credentials differ across environments. Edit this server in each environment.",
      );
    }
    const before = new Map(original.map((variable) => [variable.name, variable]));
    const current = new Map(local.map((variable) => [variable.name, variable]));
    const removed = original.filter(
      (variable) =>
        !next.some((edited) => (edited.storedAs?.variable ?? edited.name) === variable.name),
    );
    if (
      next.some((variable) => !before.has(variable.storedAs?.variable ?? variable.name)) &&
      removed.some((variable) => {
        const destination = current.get(variable.name);
        return (
          destination?.value !== variable.value ||
          destination?.sensitive !== variable.sensitive ||
          Boolean(destination?.valueRedacted) !== Boolean(variable.valueRedacted)
        );
      })
    ) {
      throw new Error(
        "Variable renames differ across environments. Edit this server in each environment.",
      );
    }
    mapped = next.map((variable) => {
      const sourceName = variable.storedAs?.variable ?? variable.name;
      const previous = before.get(sourceName);
      const destination = current.get(sourceName);
      if (
        !previous ||
        !destination ||
        previous.value !== variable.value ||
        previous.sensitive !== variable.sensitive ||
        Boolean(previous.valueRedacted) !== Boolean(variable.valueRedacted)
      )
        return variable;
      const { valueRedacted: _redacted, storedAs, ...rest } = variable;
      return {
        ...rest,
        value: destination.value,
        sensitive: destination.sensitive,
        ...(destination.valueRedacted ? { valueRedacted: true } : {}),
        ...(destination.valueRedacted
          ? storedAs
            ? { storedAs }
            : renamedFrom
              ? { storedAs: { server: renamedFrom, variable: destination.name } }
              : {}
          : {}),
      };
    });
  }
  return edited.type === "stdio" ? { ...edited, env: mapped } : { ...edited, headers: mapped };
}

export type McpServerDraftResult =
  | { readonly ok: true; readonly name: string; readonly transport: McpServerTransport }
  | {
      readonly ok: false;
      readonly field: "name" | "command" | "url" | "variables";
      readonly message: string;
    };

/** `storedName` is the server's saved name when editing, so renames keep its secrets. */
export function mcpServerFromDraft(
  draft: McpServerDraft,
  takenNames: ReadonlySet<string>,
  storedName: string | null = null,
): McpServerDraftResult {
  const name = draft.name.trim();
  if (!isValidMcpServerName(name)) {
    return {
      ok: false,
      field: "name",
      message:
        name === "t3-code"
          ? m(msg("t3-code is reserved for T3 Code's own server."))
          : m(msg("Use lowercase letters, digits, - or _, starting with a letter.")),
    };
  }
  if (takenNames.has(name)) {
    return { ok: false, field: "name", message: m(msg("A server with this name already exists.")) };
  }
  const variableNames = new Set<string>();
  for (const variable of draft.type === "stdio" ? draft.env : draft.headers) {
    const name = variable.name.trim();
    if (name.length === 0) {
      if (variable.value.length > 0 || variable.stored) {
        return {
          ok: false,
          field: "variables",
          message: m(msg("Enter a variable name or remove the row.")),
        };
      }
      continue;
    }
    // Plain text needs a real value; saving an empty one would delete the stored secret.
    if (variable.storedName !== undefined && !variable.sensitive && variable.value.length === 0) {
      return {
        ok: false,
        field: "variables",
        message: m(
          msg`Enter a value for ${{ value0: name }}, or keep it secret to reuse the stored value.`,
        ),
      };
    }
    const key = draft.type === "http" ? name.toLowerCase() : name;
    if (variableNames.has(key)) {
      return {
        ok: false,
        field: "variables",
        message: m(
          msg`Duplicate ${{ value0: draft.type === "stdio" ? "environment variable" : "header" }} name: ${{ value1: name }}.`,
        ),
      };
    }
    variableNames.add(key);
  }
  if (draft.type === "stdio") {
    const command = draft.command.trim();
    if (command.length === 0) {
      return {
        ok: false,
        field: "command",
        message: m(msg("Enter the command that starts the server.")),
      };
    }
    return {
      ok: true,
      name,
      transport: {
        type: "stdio",
        command,
        args: [...parseArgs(draft.args)],
        env: variablesFromDrafts(draft.env, { name, storedName }),
      },
    };
  }
  const url = draft.url.trim();
  if (!/^https?:\/\/\S+$/i.test(url)) {
    return { ok: false, field: "url", message: m(msg("Enter an http:// or https:// URL.")) };
  }
  return {
    ok: true,
    name,
    transport: {
      type: "http",
      url,
      headers: variablesFromDrafts(draft.headers, { name, storedName }),
      ...(draft.oauth ? { auth: oauthFromDraft(draft) } : {}),
    },
  };
}

function oauthFromDraft(draft: McpServerDraft): McpOAuthSettings {
  const scopes = draft.oauthScopes.split(/\s+/).filter((scope) => scope.length > 0);
  const clientId = draft.oauthClientId.trim();
  return clientId.length > 0 ? { type: "oauth", scopes, clientId } : { type: "oauth", scopes };
}

/**
 * Read the JSON snippet MCP vendors publish (`{"mcpServers": {...}}`, a bare
 * `{"name": {...}}` map, or one server object) into a draft. Values in `env`
 * and `headers` are marked sensitive, since that is where keys go.
 */
export function parseMcpServerJson(text: string): McpServerDraft | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  let record = parsed as Record<string, unknown>;
  for (const key of ["mcpServers", "servers", "mcp"]) {
    const nested = record[key];
    if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
      record = nested as Record<string, unknown>;
      break;
    }
  }
  const isServer = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (("command" in value &&
      (typeof value.command === "string" ||
        (Array.isArray(value.command) &&
          value.command.length > 0 &&
          value.command.every((part) => typeof part === "string")))) ||
      ("url" in value && typeof value.url === "string") ||
      ("serverUrl" in value && typeof value.serverUrl === "string") ||
      ("httpUrl" in value && typeof value.httpUrl === "string"));
  const [name, server] = isServer(record)
    ? ["", record]
    : (Object.entries(record).find(([, value]) => isServer(value)) ?? ["", undefined]);
  if (server === undefined || !isServer(server)) return null;
  // Variable values must be scalars; an object or array makes the whole config invalid.
  const toVariables = (value: unknown) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
    const entries = Object.entries(value as Record<string, unknown>);
    if (!entries.every(([, entry]) => ["string", "number", "boolean"].includes(typeof entry))) {
      return null;
    }
    return entries.map(([key, entry]) => ({
      id: nextMcpVariableDraftId(),
      name: key,
      value: String(entry),
      sensitive: true,
      stored: false,
    }));
  };
  const url = [server.url, server.serverUrl, server.httpUrl].find(
    (value) => typeof value === "string",
  );
  if (typeof url === "string") {
    const headers = toVariables(server.headers);
    if (headers === null) return null;
    // Vendor snippets for hosted servers give only a URL and leave sign-in to
    // OAuth; one that sends its own headers authenticates with those instead.
    return {
      ...EMPTY_MCP_SERVER_DRAFT,
      name: name.toLowerCase(),
      type: "http",
      url,
      headers,
      oauth: headers.length === 0,
    };
  }
  const commandValue = server.command;
  const commandParts = Array.isArray(commandValue)
    ? commandValue.filter((part): part is string => typeof part === "string")
    : typeof commandValue === "string"
      ? [commandValue]
      : [];
  const [command = "", ...commandArgs] = commandParts;
  const args = Array.isArray(server.args)
    ? server.args.filter((arg): arg is string => typeof arg === "string")
    : [];
  const env = toVariables(server.env ?? server.environment);
  if (env === null) return null;
  return {
    ...EMPTY_MCP_SERVER_DRAFT,
    name: name.toLowerCase(),
    type: "stdio",
    command,
    args: formatArgs([...commandArgs, ...args]),
    env,
  };
}

import { fileDisplayName } from "@t3tools/shared/path";

const MCP_SERVER_GROUPS = ["signed-in", "needs-sign-in", "other"] as const;
export type McpServerGroup = (typeof MCP_SERVER_GROUPS)[number];

export type McpServerNoteKind =
  | "signed-in-turned-off"
  | "signed-in-local"
  | "signed-in-insecure"
  | "unreachable"
  | "headers"
  | "no-sign-in"
  | "local"
  | "insecure"
  | "turned-off";

export type McpServerNoteTone = "ready" | "muted" | "warning" | "error";

export interface McpServerNote {
  readonly kind: McpServerNoteKind;
  readonly tone: McpServerNoteTone;
}

export interface GroupedMcpServers {
  readonly group: McpServerGroup;
  readonly servers: ReadonlyArray<McpGatewayServer>;
}

/** Own entries only: a name such as `constructor` would otherwise read `Object.prototype`. */
export function configOf(
  configs: Readonly<Record<string, McpServerConfig>>,
  name: string,
): McpServerConfig | undefined {
  return Object.hasOwn(configs, name) ? configs[name] : undefined;
}

/**
 * The Labs gateway being off is stated once for the section, so rows still group by whether T3
 * holds a sign-in or can sign in once the gateway is on.
 */
export function classifyMcpServerGroup(server: McpGatewayServer): McpServerGroup {
  if (server.signIn === "signed-in") return "signed-in";
  const unavailable = server.unavailable === "labs-off" ? undefined : server.unavailable;
  return server.signIn === "signed-out" && unavailable === undefined ? "needs-sign-in" : "other";
}

/**
 * Short row status when the group heading alone doesn't explain the server's state.
 * Active signed-in and needs-sign-in rows return null so the address can use the full width.
 */
export function mcpServerNote(
  server: McpGatewayServer,
  config: McpServerConfig | undefined,
): McpServerNote | null {
  if (server.signIn === "signed-in") {
    switch (server.unavailable) {
      case "turned-off":
        return { kind: "signed-in-turned-off", tone: "warning" };
      case "runs-locally":
        return { kind: "signed-in-local", tone: "warning" };
      case "insecure-address":
        return { kind: "signed-in-insecure", tone: "warning" };
      case "labs-off":
      default:
        return null;
    }
  }

  if (classifyMcpServerGroup(server) === "needs-sign-in") return null;

  switch (server.unavailable) {
    case "turned-off":
      return { kind: "turned-off", tone: "muted" };
    case "runs-locally":
      return { kind: "local", tone: "ready" };
    case "insecure-address":
      return { kind: "insecure", tone: "warning" };
    case "labs-off":
    default:
      if (server.signIn === "unreachable") {
        return { kind: "unreachable", tone: "error" };
      }
      if (server.signIn === "no-sign-in") {
        return config?.transport.type === "http" && config.transport.headers.length > 0
          ? { kind: "headers", tone: "ready" }
          : { kind: "no-sign-in", tone: "ready" };
      }
      return null;
  }
}

function serverSortRank(server: McpGatewayServer): number {
  if (server.signIn === "signed-in") {
    return server.unavailable === undefined || server.unavailable === "labs-off" ? 0 : 1;
  }
  switch (server.unavailable) {
    case "turned-off":
      return 3;
    case "insecure-address":
      return 2;
    case "runs-locally":
      return 1;
    case "labs-off":
    default:
      return server.signIn === "unreachable" ? 0 : 1;
  }
}

export function groupMcpServers(servers: ReadonlyArray<McpGatewayServer>): {
  readonly groups: ReadonlyArray<GroupedMcpServers>;
  readonly showGroupHeaders: boolean;
} {
  const buckets = new Map<McpServerGroup, Array<McpGatewayServer>>();
  for (const server of servers) {
    const group = classifyMcpServerGroup(server);
    const list = buckets.get(group);
    if (list) list.push(server);
    else buckets.set(group, [server]);
  }

  const groups: Array<GroupedMcpServers> = [];
  for (const group of MCP_SERVER_GROUPS) {
    const list = buckets.get(group);
    if (!list || list.length === 0) continue;
    groups.push({
      group,
      servers: list.toSorted(
        (left, right) =>
          serverSortRank(left) - serverSortRank(right) || left.name.localeCompare(right.name),
      ),
    });
  }

  const showGroupHeaders =
    groups.length > 1 || (groups.length === 1 && groups[0]!.group !== "other");
  return { groups, showGroupHeaders };
}

/** Which OAuth-backed servers are affected while the Labs MCP gateway switch is off. */
export function gatewayOffImpact(
  enabled: boolean,
  servers: ReadonlyArray<McpGatewayServer>,
): "sign-in-and-use" | "sign-in" | "use" | null {
  if (enabled) return null;
  let hasSignedIn = false;
  let hasSignedOut = false;
  for (const server of servers) {
    if (server.unavailable !== "labs-off") continue;
    if (server.signIn === "signed-in") hasSignedIn = true;
    else if (server.signIn === "signed-out") hasSignedOut = true;
  }
  if (hasSignedIn && hasSignedOut) return "sign-in-and-use";
  if (hasSignedOut) return "sign-in";
  if (hasSignedIn) return "use";
  return null;
}

const variablesOf = (transport: McpServerTransport) =>
  transport.type === "stdio" ? transport.env : transport.headers;

// Arguments compare one by one: `["a b"]` and `["a", "b"]` show the same command line.
function sameAddress(found: McpServerTransport, saved: McpServerTransport): boolean {
  if (found.type === "http" || saved.type === "http") {
    return found.type === "http" && saved.type === "http" && found.url === saved.url;
  }
  return (
    found.command === saved.command &&
    found.args.length === saved.args.length &&
    found.args.every((arg, index) => arg === saved.args[index])
  );
}

// Variables or headers match by name, and `${NAME}` references by value too; a written value
// is re-entered on import, so it can't be compared.
function sameVariables(found: McpServerTransport, saved: McpServerTransport): boolean {
  const ours = variablesOf(saved);
  const theirs = variablesOf(found);
  return (
    ours.length === theirs.length &&
    theirs.every((variable) =>
      ours.some(
        (own) => own.name === variable.name && (variable.sensitive || own.value === variable.value),
      ),
    )
  );
}

/**
 * Added when T3 has the server at the same address and variables under the agent's name, or the
 * `-<n>` name an import picks when that one is taken; a different server sharing the name is still
 * offered.
 */
export function isAgentMcpServerInT3(
  server: AgentMcpServer,
  configs: Readonly<Record<string, McpServerConfig>>,
): boolean {
  const transport = server.transport;
  if (transport === undefined) return false;
  const base = suggestMcpServerName(server.name, new Set());
  return Object.entries(configs).some(
    ([name, config]) =>
      (name === base ||
        (name.startsWith(`${base}-`) && /^\d+$/.test(name.slice(base.length + 1)))) &&
      sameAddress(transport, config.transport) &&
      sameVariables(transport, config.transport),
  );
}

export function sortAgentMcpServers(
  servers: ReadonlyArray<AgentMcpServer>,
  configs: Readonly<Record<string, McpServerConfig>>,
): ReadonlyArray<AgentMcpServer> {
  const rank = (server: AgentMcpServer) => {
    if (server.transport === undefined) return 2;
    return isAgentMcpServerInT3(server, configs) ? 1 : 0;
  };
  return servers.toSorted(
    (left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name),
  );
}

/** Short label for the From column, using project folder names instead of full paths. */
export function formatAgentSourcesCompact(sources: ReadonlyArray<AgentMcpServerSource>): string {
  const labels: Array<string> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const label =
      source.project === undefined
        ? source.agent
        : `${source.agent} · ${fileDisplayName(source.project)}`;
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels.join(", ");
}

/** Full origin details for hover/focus tooltips, including full project folders and config files. */
export function formatAgentSourcesDetail(sources: ReadonlyArray<AgentMcpServerSource>): string {
  const lines: Array<string> = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const line =
      source.project === undefined
        ? `${source.agent} (${source.file})`
        : `${source.agent} · ${source.project} (${source.file})`;
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return lines.join("\n");
}
