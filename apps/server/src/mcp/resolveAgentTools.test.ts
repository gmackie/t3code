import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { listAgentTools, proxyOAuthServers, resolveAgentTools } from "./resolveAgentTools.ts";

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

  it("lists a provider's skills for the thread's folder when it scanned one, as the composer does", () => {
    const claudeInFolder = {
      ...provider(claude, [skill("machine-only")]),
      workspaceSnapshots: [{ cwd: "/work", skills: [skill("lint")] }],
    } as unknown as ServerProvider;
    const listed = (cwd: string | undefined) =>
      listAgentTools({
        settings,
        projectId: null,
        overrides: undefined,
        providers: [claudeInFolder],
        cwd,
      }).skills.map((row) => row.name);
    expect(listed("/work")).toEqual(["lint"]);
    expect(listed("/elsewhere")).toEqual(["machine-only"]);
  });
});

describe("proxyOAuthServers", () => {
  it("routes only OAuth servers through T3 with the session credential", () => {
    const tools = {
      servers: [
        {
          name: "linear",
          transport: {
            type: "http" as const,
            url: "https://mcp.example/mcp",
            headers: [],
            auth: { type: "oauth" as const, scopes: [] },
          },
        },
        {
          name: "local",
          transport: { type: "stdio" as const, command: "local-mcp", args: [], env: [] },
        },
      ],
      disabledSkills: [],
      fingerprint: "settings-fingerprint",
    };
    const proxied = proxyOAuthServers(tools, {
      endpoint: "http://127.0.0.1:3773/mcp",
      authorizationHeader: "Bearer session-token",
    });
    expect(proxied.fingerprint).toBe("settings-fingerprint");
    expect(proxied.servers).toEqual([
      {
        name: "linear",
        transport: {
          type: "http",
          url: "http://127.0.0.1:3773/mcp/servers/linear",
          headers: [{ name: "Authorization", value: "Bearer session-token", sensitive: true }],
        },
      },
      tools.servers[1],
    ]);
  });
});
