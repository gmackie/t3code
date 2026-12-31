import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import { describe, expect, it } from "vite-plus/test";

import { allowsGmackoRelay, listAgentTools, resolveAgentTools } from "./resolveAgentTools.ts";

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
  it("never fills a disabled, managed or explicitly configured portal with an account grant", () => {
    const empty = { ...DEFAULT_SERVER_SETTINGS, gmackoPortalOnly: true };
    const policy = { organization: "Example", lockedSettings: [] };
    const allowed = (overrides: Partial<ServerSettings>) =>
      allowsGmackoRelay({ ...empty, ...overrides }, projectId, undefined, policy);
    expect(allowed({})).toBe(true);
    expect(allowed({ gmackoPortalOnly: false })).toBe(true);
    expect(allowed({ mcpServers: { gmacko: settings.mcpServers.github } })).toBe(false);
    expect(allowed({ mcpServers: { gmacko: settings.mcpServers.docs } })).toBe(false);
    expect(allowed({ disabledAgentMcpServers: ["gmacko"] })).toBe(false);
    expect(
      allowed({
        projectSettingsOverrides: {
          [projectId]: { mcpServers: { gmacko: { enabled: false } } },
        },
      }),
    ).toBe(false);
    expect(allowsGmackoRelay(empty, projectId, { mcpServers: { gmacko: false } }, policy)).toBe(
      false,
    );
    expect(
      allowsGmackoRelay(empty, projectId, undefined, { ...policy, limits: { connect: false } }),
    ).toBe(false);
    expect(
      allowsGmackoRelay(empty, projectId, undefined, { ...policy, lockedSettings: ["mcpServers"] }),
    ).toBe(false);
  });

  it("keeps hosted credentials within the selected project and endpoint", () => {
    const other = ProjectId.make("project-b");
    const name = "reports";
    const url = "https://data.test/mcp";
    const server = {
      enabled: true,
      transport: {
        type: "http" as const,
        url,
        headers: [{ name: "Authorization", value: "Bearer ${TOKEN}", sensitive: false }],
      },
    };
    const pin = { name, url, projectId };
    const overrides = { mcpServers: { [name]: server } };
    const local = {
      ...settings,
      gmackoPortalOnly: true,
      gmackoPortalMachineServers: [name],
      gmackoPortalHostedServers: [pin],
      projectSettingsOverrides: { [projectId]: overrides, [other]: overrides },
    } satisfies ServerSettings;
    const resolve = (input: ServerSettings, id: ProjectId | null) =>
      resolveAgentTools(input, id, { mcpServers: { [name]: true } }).servers;
    expect(resolve(local, projectId)).toEqual([{ name, transport: server.transport }]);
    expect(resolve(local, other)).toEqual([]);
    expect(resolve(local, null)).toEqual([]);
    expect(resolve({ ...local, gmackoPortalHostedServers: [] }, projectId)).toEqual([]);
    expect(
      resolve(
        { ...local, gmackoPortalHostedServers: [{ ...pin, url: url + "/other" }] },
        projectId,
      ),
    ).toEqual([]);
    expect(resolveAgentTools(local, projectId, { mcpServers: { [name]: false } }).servers).toEqual(
      [],
    );
    const global = {
      ...local,
      gmackoPortalHostedServers: [{ name, url }],
      mcpServers: { [name]: server },
    };
    expect(resolve(global, null)).toEqual([{ name, transport: server.transport }]);
    expect(resolve(global, projectId)).toEqual([]);
    expect(resolve({ ...global, gmackoPortalHostedServers: [] }, null)).toEqual([]);
    expect(
      resolve(
        { ...global, gmackoPortalHostedServers: [pin], projectSettingsOverrides: {} },
        projectId,
      ),
    ).toEqual([]);
    expect(
      resolve(
        {
          ...global,
          projectSettingsOverrides: { [projectId]: { mcpServers: { [name]: { enabled: false } } } },
        },
        projectId,
      ),
    ).toEqual([]);
  });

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
    const local = {
      ...only,
      gmackoPortalMachineServers: ["docs", "tracker", "github", "bob", "remote"],
      mcpServers: {
        ...only.mcpServers,
        bob: {
          enabled: true,
          transport: { type: "http", url: "http://127.0.0.1:5178/mcp", headers: [] },
        },
        remote: { ...settings.mcpServers.github, enabled: true },
      },
    } satisfies ServerSettings;
    const selected = resolveAgentTools(local, projectId, overrides);
    expect(selected.servers.map((server) => server.name)).toEqual(["bob", "docs", "gmacko"]);
    expect(selected.portalOnly).toBe(true);
    expect(
      listAgentTools({ settings: local, projectId, overrides, providers: [] }).mcpServers.map(
        (server) => server.name,
      ),
    ).toEqual(["bob", "docs", "gmacko"]);
    const changed = {
      ...local,
      projectSettingsOverrides: {
        [projectId]: { mcpServers: { docs: local.mcpServers.bob, bob: { enabled: false } } },
      },
    };
    expect(
      resolveAgentTools(changed, projectId, {
        mcpServers: { docs: true, bob: true },
      }).servers,
    ).toEqual([{ name: "gmacko", transport: gmacko.transport }]);
    expect(
      resolveAgentTools(local, projectId, {
        mcpServers: { docs: false, bob: false },
      }).servers,
    ).toEqual([{ name: "gmacko", transport: gmacko.transport }]);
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
