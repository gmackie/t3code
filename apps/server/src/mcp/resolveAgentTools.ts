// oxlint-disable effecttsgo/node-builtin-import -- The synchronous settings resolver uses Node's synchronous digest.
import * as NodeCrypto from "node:crypto";
import {
  type AgentToolsList,
  type AgentToolsMcpServer,
  type AgentToolsSkill,
  mcpServerTransportSummary,
  type ResolvedMcpServer,
  type ThreadToolOverrides,
} from "@t3tools/contracts/agentTools";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  applyThreadToolOverrides,
  isSkillDisabled,
  isT3McpServer,
  mcpServerStartsEagerly,
} from "@t3tools/shared/agentTools";
import {
  allowsSharedGmackoPortal,
  approvedGmackoServer,
  GMACKO_SERVER,
} from "@t3tools/shared/gmackoPortal";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import {
  T3_MCP_PORTAL_NAME,
  type McpProviderSessionTools,
} from "@t3tools/provider-core/server/mcpSession";

function projectTools(settings: ServerSettings, projectId: ProjectId | null): ServerSettings {
  const project = resolveProjectSettings(settings, projectId).settings;
  if (!settings.gmackoPortalOnly) return project;

  const mcpServers = Object.fromEntries(
    Object.entries(project.mcpServers).filter(([name]) =>
      approvedGmackoServer(settings, name, projectId ?? undefined),
    ),
  );
  return { ...project, mcpServers };
}

/** Check raw settings before disabled or unavailable servers are filtered out. */
export function allowsGmackoRelay(
  settings: ServerSettings,
  projectId: ProjectId,
  overrides: ThreadToolOverrides | undefined,
  policy: ManagedPolicySummary | undefined,
) {
  return (
    allowsSharedGmackoPortal(settings, policy) &&
    !isManagedSettingPath(
      policy,
      `projectSettingsOverrides.${projectId}.mcpServers.${GMACKO_SERVER}`,
    ) &&
    settings.projectSettingsOverrides[projectId]?.mcpServers?.[GMACKO_SERVER] === undefined &&
    overrides?.mcpServers?.[GMACKO_SERVER] !== false
  );
}

/**
 * A thread's tools from secret-materialized settings: project overrides, then
 * the thread's own, disabled servers dropped. The fingerprint covers the full
 * config (a rotated secret counts); it stays on the server and is only compared,
 * never sent or logged.
 */
export function resolveAgentTools(
  settings: ServerSettings,
  projectId: ProjectId | null,
  threadOverrides?: ThreadToolOverrides,
): McpProviderSessionTools {
  const effective = applyThreadToolOverrides(projectTools(settings, projectId), threadOverrides);
  const servers: ResolvedMcpServer[] = Object.entries(effective.mcpServers)
    .filter(([name, server]) => server.enabled && name !== T3_MCP_PORTAL_NAME)
    .map(([name, { transport }]) => ({
      name,
      transport,
      ...(transport.type === "stdio" && mcpServerStartsEagerly(settings, projectId, name)
        ? { eager: true }
        : {}),
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
  // A server T3 itself gives the agent has its own switch; the list only reaches the agent's own.
  const agentServersOff = settings.disabledAgentMcpServers.filter(
    (name) => name !== T3_MCP_PORTAL_NAME && !isT3McpServer(settings, name),
  );
  return agentTools(servers, effective.disabledSkills, agentServersOff, settings.gmackoPortalOnly);
}

export function agentTools(
  servers: ReadonlyArray<ResolvedMcpServer>,
  skills: ReadonlyArray<string>,
  agentServersOff: ReadonlyArray<string> = [],
  portalOnly = false,
): McpProviderSessionTools {
  const disabledSkills = [...new Set(skills)].toSorted();
  const disabledAgentMcpServers = [...new Set(agentServersOff)].toSorted();
  const fingerprint =
    !portalOnly &&
    servers.length === 0 &&
    disabledSkills.length === 0 &&
    disabledAgentMcpServers.length === 0
      ? ""
      : NodeCrypto.createHash("sha256")
          .update(JSON.stringify({ servers, disabledSkills, disabledAgentMcpServers, portalOnly }))
          .digest("hex");
  return {
    servers,
    ...(portalOnly ? { portalOnly } : {}),
    disabledSkills,
    ...(disabledAgentMcpServers.length === 0 ? {} : { disabledAgentMcpServers }),
    fingerprint,
  };
}

const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name.localeCompare(right.name);

/**
 * What a thread's sessions get, for a client to show. Skills come from the
 * providers' own scans; one a provider's config already turns off is left out,
 * since T3 can only add "off" rules.
 */
export function listAgentTools(input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly overrides: ThreadToolOverrides | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The folder the thread's agents work in; its scanned skills replace the machine's, as in the composer. */
  readonly cwd?: string | undefined;
}): AgentToolsList {
  const project = projectTools(input.settings, input.projectId);
  const effective = applyThreadToolOverrides(project, input.overrides);
  const projectEntries =
    input.projectId === null
      ? undefined
      : input.settings.projectSettingsOverrides[input.projectId]?.mcpServers;
  const mcpServers = Object.entries(project.mcpServers)
    .map(([name, server]): AgentToolsMcpServer => {
      const own = projectEntries !== undefined && Object.hasOwn(projectEntries, name);
      return {
        name,
        summary: mcpServerTransportSummary(server.transport),
        definedBy: own && projectEntries[name]!.transport !== undefined ? "project" : "settings",
        settingsEnabled: server.enabled,
        enabled: effective.mcpServers[name]!.enabled,
      };
    })
    .toSorted(byName);
  const skills = new Map<
    string,
    { name: string; description?: string; providers: ProviderInstanceId[] }
  >();
  for (const provider of input.providers) {
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.cwd);
    for (const skill of workspace?.skills ?? provider.skills) {
      if (!skill.enabled) continue;
      const key = skill.name.toLowerCase();
      const entry = skills.get(key) ?? {
        name: skill.name,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        providers: [],
      };
      if (!entry.providers.includes(provider.instanceId)) entry.providers.push(provider.instanceId);
      skills.set(key, entry);
    }
  }
  return {
    mcpServers,
    skills: [...skills.values()]
      .map((skill): AgentToolsSkill => ({
        ...skill,
        settingsEnabled: !isSkillDisabled(project.disabledSkills, skill.name),
        enabled: !isSkillDisabled(effective.disabledSkills, skill.name),
      }))
      .toSorted(byName),
  };
}
