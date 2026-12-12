import { describe, expect, it } from "vite-plus/test";

import { gmackoPortalConfig, gmackoPortalConnection, gmackoPortalOrigin } from "./gmackoPortal.ts";

describe("Gmacko Portal MCP", () => {
  it("accepts the console origin or the canonical MCP endpoint and never stores URL credentials", () => {
    for (const address of [
      "https://Portal.example",
      "https://portal.example/",
      "https://portal.example/mcp",
    ]) {
      expect(gmackoPortalOrigin(address)).toBe("https://portal.example");
    }
    for (const address of [
      "http://portal.example/mcp",
      "https://user@portal.example/mcp",
      "https://portal.example/mcp?token=private",
      "https://portal.example/#private",
      "https://portal.example/other/mcp",
      "https://portal.example/../mcp",
      "https://${HOST}/mcp",
      "example.com",
    ]) {
      expect(gmackoPortalOrigin(address)).toBeNull();
    }
  });

  it("keeps fleet and administration scopes opt-in and preserves the off switch", () => {
    const basic = {
      origin: "https://portal.example",
      clientId: "",
      manage: false,
      fleet: false,
      orchestrate: false,
    };
    expect(gmackoPortalConfig(basic).transport).toEqual({
      type: "http",
      url: "https://portal.example/mcp",
      headers: [],
      auth: { type: "oauth", scopes: ["portal:read", "portal:call"] },
    });
    const restricted = gmackoPortalConfig({ ...basic, orchestrate: true });
    expect(restricted.transport.auth.scopes).not.toContain("fleet:manage");
    const elevated = gmackoPortalConfig(
      { ...basic, manage: true, fleet: true, orchestrate: true, clientId: "  t3  " },
      false,
    );
    expect(elevated.enabled).toBe(false);
    expect(elevated.transport.auth).toEqual({
      type: "oauth",
      clientId: "t3",
      scopes: ["portal:read", "portal:call", "portal:manage", "fleet:read", "fleet:manage"],
    });
  });

  it("recognizes only explicit cloud connections and leaves local, plugin and custom entries alone", () => {
    const server = {
      enabled: false,
      transport: {
        type: "http",
        url: "https://portal.example:8443/mcp",
        auth: { type: "oauth", scopes: ["portal:read", "portal:call"] },
        headers: [],
      },
    } as const;
    expect(gmackoPortalConnection(server)?.origin).toBe("https://portal.example:8443");
    expect(
      gmackoPortalConnection({
        ...server,
        transport: { ...server.transport, url: "https://portal.example" },
      }),
    ).toBeNull();
    expect(
      gmackoPortalConnection({
        ...server,
        transport: { ...server.transport, auth: { type: "oauth", scopes: [] } },
      }),
    ).toBeNull();
    for (const scopes of [
      ["portal:read"],
      ["portal:read", "portal:call", "custom:permissions"],
      ["portal:read", "portal:call", "fleet:manage"],
    ]) {
      expect(
        gmackoPortalConnection({
          ...server,
          transport: { ...server.transport, auth: { type: "oauth", scopes } },
        }),
      ).toBeNull();
    }
    expect(
      gmackoPortalConnection({ ...server, plugin: { id: "other", displayName: "Other" } }),
    ).toBeNull();
    expect(
      gmackoPortalConnection({
        ...server,
        transport: { type: "stdio", command: "gmacko", args: [], env: [] },
      }),
    ).toBeNull();
  });
});
