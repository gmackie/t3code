import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import { describe, expect, it } from "vite-plus/test";

import { listAgentTools, resolveAgentTools } from "./resolveAgentTools.ts";

const projectId = ProjectId.make("project-a");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const skill = (name: string, enabled = true) => ({ name, path: `/skills/${name}`, enabled });
const provider = (
  instanceId: ProviderInstanceId,
  skills: ReturnType<typeof skill>[],
): ServerProvider => ({ instanceId, skills }) as unknown as ServerProvider;

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    github: {
      enabled: false,
      transport: { type: "http", url: "https://api.example.com/mcp", headers: [] },
    },
    docs: {
      enabled: true,
      transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
    },
  },
  disabledSkills: ["grill-me"],
  projectSettingsOverrides: {
    [projectId]: {
      mcpServers: {
        tracker: {
          enabled: true,
          transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
        },
      },
    },
  },
} satisfies ServerSettings;

describe("listAgentTools", () => {
  it("shows the thread's switches next to what settings give", () => {
    const overrides = { mcpServers: { github: true, docs: false }, skills: { "grill-me": true } };
    const listed = listAgentTools({
      settings,
      projectId,
      overrides,
      providers: [
        provider(claude, [skill("grill-me"), skill("Review"), skill("off-in-provider", false)]),
        provider(codex, [skill("review")]),
      ],
    });

    expect(listed.mcpServers).toEqual([
      {
        name: "docs",
        summary: "node docs.mjs",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: false,
      },
      {
        name: "github",
        summary: "https://api.example.com/mcp",
        definedBy: "settings",
        settingsEnabled: false,
        enabled: true,
      },
      {
        name: "tracker",
        summary: "tracker-mcp",
        definedBy: "project",
        settingsEnabled: true,
        enabled: true,
      },
    ]);
    // Skills are one row per name across providers; one a provider turned off is not offered.
    expect(listed.skills).toEqual([
      { name: "grill-me", providers: [claude], settingsEnabled: false, enabled: true },
      { name: "Review", providers: [claude, codex], settingsEnabled: true, enabled: true },
    ]);
    // Sessions get the same answer the list shows.
    expect(
      resolveAgentTools(settings, projectId, overrides).servers.map((server) => server.name),
    ).toEqual(["github", "tracker"]);
  });
});

describe("resolveAgentTools", () => {
  it("restricts portal-only sessions to the environment portal even with project and thread overrides", () => {
    const gmacko = {
      enabled: true,
      transport: {
        type: "http",
        url: "https://mcp.example.com/mcp",
        headers: [],
        auth: { type: "oauth", scopes: ["portal:read", "portal:call"] },
      },
    } satisfies ServerSettings["mcpServers"][string];
    const only = {
      ...settings,
      gmackoPortalOnly: true,
      mcpServers: { ...settings.mcpServers, gmacko },
    };
    const overrides = { mcpServers: { github: true, tracker: true, docs: true } };
    const tools = resolveAgentTools(only, projectId, overrides);
    expect(tools.servers).toEqual([{ name: "gmacko", transport: gmacko.transport }]);
    expect(tools.portalOnly).toBe(true);
    expect(tools.disabledSkills).toEqual(["grill-me"]);
    const listed = listAgentTools({ settings: only, projectId, overrides, providers: [] });
    expect(listed.mcpServers.map((server) => server.name)).toEqual(["gmacko"]);
    const shadowed = {
      ...only,
      projectSettingsOverrides: {
        [projectId]: { mcpServers: { gmacko: settings.mcpServers.docs } },
      },
    };
    expect(resolveAgentTools(shadowed, projectId).servers).toEqual([]);
    expect(
      listAgentTools({ settings: shadowed, projectId, overrides, providers: [] }).mcpServers,
    ).toEqual([]);
    const disabled = { ...only, mcpServers: { gmacko: { ...gmacko, enabled: false } } };
    expect(
      resolveAgentTools(disabled, projectId, { mcpServers: { gmacko: true } }).servers,
    ).toEqual([]);
    expect(resolveAgentTools(only, projectId, { mcpServers: { gmacko: false } }).servers).toEqual(
      [],
    );
    expect(resolveAgentTools({ ...only, mcpServers: settings.mcpServers }, null).servers).toEqual(
      [],
    );
    const ordinary = resolveAgentTools({ ...only, gmackoPortalOnly: false }, projectId);
    expect(ordinary.servers.map((server) => server.name)).toEqual(["docs", "gmacko", "tracker"]);
    expect(tools.fingerprint).not.toEqual(
      resolveAgentTools({ ...settings, mcpServers: { gmacko } }, null).fingerprint,
    );
  });

  it("turns off only the agents' own servers, never one T3 gives them", () => {
    const off = { ...settings, disabledAgentMcpServers: ["figma", "docs", "tracker", "figma"] };
    const tools = resolveAgentTools(off, projectId);
    expect(tools.disabledAgentMcpServers).toEqual(["figma"]);
    expect(tools.servers.map((server) => server.name)).toEqual(["docs", "tracker"]);
    // The notice and every project agree: a name T3 defines in a project is never "turned off".
    expect(resolveAgentTools(off, null).disabledAgentMcpServers).toEqual(["figma"]);
    expect(["figma", "docs", "tracker"].filter((name) => isAgentMcpServerOff(off, name))).toEqual([
      "figma",
    ]);
  });
});

it("prevents an upstream or disabled-server entry from shadowing the built-in portal", () => {
  const tools = resolveAgentTools(
    {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: { "t3code-gmacko": settings.mcpServers.docs },
      disabledAgentMcpServers: ["t3code-gmacko", "personal"],
    },
    null,
  );
  expect(tools.servers).toEqual([]);
  expect(tools.disabledAgentMcpServers).toEqual(["personal"]);
});
