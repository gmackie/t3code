import { describe, expect, it } from "vite-plus/test";

import type {
  GmackoReleaseInput,
  GmackoReleaseResult,
  GmackoReleaseView,
} from "@t3tools/contracts";

import {
  createReleaseTracker,
  gmackoPortalConfig,
  gmackoPortalConnection,
  gmackoPortalOrigin,
} from "./gmackoPortal.ts";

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

describe("Relay release tracker", () => {
  const release = (digit: string): GmackoReleaseView => ({
    operationId: `operation:relay-${digit.repeat(64)}:upload:1`,
    planDigest: `sha256:${digit.repeat(64)}`,
    mergeSha: digit.repeat(40),
    stage: "staging",
    leg: "upload",
    revision: 2,
    observedAt: 1,
    decision: "none",
    execution: "planned",
    delivery: "pending",
  });
  const tracked = (reply: (input: GmackoReleaseInput) => GmackoReleaseResult | null) => {
    const sent: string[] = [];
    const tracker = createReleaseTracker(async (input) => {
      sent.push(input.tool);
      return reply(input);
    });
    return { sent, tracker };
  };

  it("submits once when the reply is lost, then only reads that operation, even after reopening", async () => {
    const view = release("1");
    const reply = (input: GmackoReleaseInput) =>
      input.tool === "relay_release_request" ? null : { release: view, canRequest: true };
    const first = tracked(reply);
    await first.tracker.lookup(view.mergeSha);
    await Promise.all([first.tracker.request(), first.tracker.request()]);
    expect(first.tracker.snapshot()).toEqual({ phase: "unknown", operationId: view.operationId });
    await first.tracker.refresh();
    await first.tracker.request();
    expect(first.sent).toEqual([
      "relay_release_plan",
      "relay_release_request",
      "relay_release_status",
    ]);

    const reopened = tracked(reply);
    await reopened.tracker.lookup(view.mergeSha);
    expect(reopened.tracker.snapshot().phase).toBe("ready");
    await reopened.tracker.request();
    expect(reopened.sent).toEqual(["relay_release_plan"]);
  });

  it("drops an older revision and copies a review ID only while a fresh read still returns it", async () => {
    const view = release("2");
    const reviewRequestId = `rwc_${"3".repeat(64)}`;
    const pending = { ...view, decision: "pending", reviewRequestId } as const;
    let current: GmackoReleaseView = pending;
    const { tracker } = tracked(() => ({ release: current, canRequest: false }));
    const copied: string[] = [];
    tracker.subscribe(() => {});
    await tracker.lookup(view.operationId);
    await tracker.copyReviewId((id) => copied.push(id));
    expect(copied).toEqual([reviewRequestId]);
    current = { ...view, revision: 3, decision: "denied" };
    await tracker.copyReviewId((id) => copied.push(id));
    expect(copied).toEqual([reviewRequestId]);
    current = pending;
    await tracker.refresh();
    expect(tracker.snapshot()).toEqual({ phase: "stale", operationId: view.operationId });
  });
});
