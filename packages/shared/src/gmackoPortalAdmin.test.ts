import { describe, expect, it } from "vite-plus/test";

import { portalTools, portalUpdate } from "./gmackoPortalAdmin.ts";

const connection = {
  id: "mail",
  label: "Mail",
  enabled: true,
  tools: ["find", "send", "delete"],
  pausedTools: ["delete"],
  eligibleTools: ["find"],
  effects: { find: "read", send: "write", delete: "destructive" },
} as const;

describe("portal tool disclosure", () => {
  it("keeps policy restrictions separate from pauses so only an explicit pause can be resumed", () => {
    expect(portalTools({ canManageTools: true }, connection)).toEqual([
      { name: "find", effect: "read", availability: "available", enabled: true },
      { name: "send", effect: "write", availability: "restricted", enabled: true },
      { name: "delete", effect: "destructive", availability: "paused", enabled: false },
    ]);
  });

  it("shows new and changed tools as off and first, so turning one on names what was read", () => {
    const waiting = {
      ...connection,
      newTools: ["send"],
      changedTools: ["find"],
      pausedTools: [],
      digests: { find: "sha256:a", send: "sha256:b" },
    };
    expect(portalTools({ canManageTools: true }, waiting)).toMatchObject([
      { name: "find", availability: "changed", enabled: false, digest: "sha256:a" },
      { name: "send", availability: "new", enabled: false, digest: "sha256:b" },
      { name: "delete", availability: "restricted", enabled: true },
    ]);
  });

  it("never offers a tool change for a read-only grant, disabled connection or older portal", () => {
    const { pausedTools: _, ...legacy } = connection;
    const admin = { canManageTools: true };
    expect(portalTools({}, connection).every((tool) => tool.enabled === null)).toBe(true);
    expect(
      portalTools(admin, { ...connection, enabled: false }).every((tool) => tool.enabled === null),
    ).toBe(true);
    expect(portalTools(admin, legacy).every((tool) => tool.enabled === null)).toBe(true);
  });
});

describe("portal connection update", () => {
  it("starts with reads unless turning on all tools, which needs a portal that keeps pauses", () => {
    const allowed = {
      connection: true,
      tool: true,
      startWithReads: false,
      environment: false,
      revoke: false,
    };
    const endpoint = "https://portal.example/mcp";
    const on = { endpoint, action: "connection", id: "mail", enabled: true } as const;
    const allTools = { ...on, allTools: true } as const;
    expect(portalUpdate(on, allowed)).toBeNull();
    expect(portalUpdate(on, { ...allowed, startWithReads: true })?.arguments).toEqual({
      id: "mail",
      enabled: true,
      startWithReads: true,
    });
    expect(portalUpdate(allTools, allowed)).toEqual({
      name: "portal_connection_update",
      arguments: { id: "mail", enabled: true },
    });
    expect(portalUpdate(allTools, { ...allowed, tool: false })).toBeNull();
  });

  it("never turns on a Runway write, alone or with its whole connection", () => {
    const allowed = {
      connection: true,
      tool: true,
      startWithReads: true,
      environment: false,
      revoke: false,
    };
    const on = { endpoint: "https://portal.example/mcp", id: "runway", enabled: true } as const;
    const tool = (name: string) => ({ ...on, action: "tool", tool: name }) as const;
    expect(portalUpdate({ ...on, action: "connection", allTools: true }, allowed)).toBeNull();
    expect(portalUpdate(tool("relay_release_request"), allowed)).toBeNull();
    expect(portalUpdate(tool("relay_release_status"), allowed)).not.toBeNull();
    expect(
      portalUpdate({ ...tool("relay_release_request"), enabled: false }, allowed),
    ).not.toBeNull();
  });
});
