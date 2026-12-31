import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  type GmackoReleaseCallInput,
  type GmackoReleaseCallResult,
  type GmackoReleaseView,
} from "@t3tools/contracts/gmackoRelease";
import { RelayEnrollmentError } from "@t3tools/contracts/relayEnrollment";

import {
  createReleaseTracker,
  gmackoPortalConfig,
  gmackoPortalConnection,
  gmackoPortalOrigin,
  releasePresentation,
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
  const tracked = (reply: (input: GmackoReleaseCallInput) => GmackoReleaseCallResult | Error) => {
    const sent: string[] = [];
    const tracker = createReleaseTracker(async (input) => {
      sent.push(input.action);
      const value = reply(input);
      return value instanceof Error ? { error: value } : { value };
    });
    return { sent, tracker };
  };
  const found = (view: GmackoReleaseView, canRequest = false, unanswered = false) =>
    ({ kind: "release", release: view, canRequest, unanswered, nothingRequested: false }) as const;

  it("sends a request only after a person confirms what the machine will sign", async () => {
    const view = release("1");
    let answer: GmackoReleaseCallResult | Error = new Error("socket closed");
    let readAnswer: GmackoReleaseCallResult | Error = new Error("offline");
    const { sent, tracker } = tracked((input) =>
      input.action === "lookup"
        ? found(view, true)
        : input.action === "confirm"
          ? answer
          : input.action === "read"
            ? readAnswer
            : {
                kind: "confirm",
                confirmation: {
                  id: "one",
                  tool: "relay_release_request",
                  effect: "write",
                  values: [
                    { name: "planDigest", value: view.planDigest },
                    { name: "leg", value: "upload" },
                  ],
                  operationId: view.operationId,
                  mergeSha: view.mergeSha,
                  machineId: "machine-1",
                  target: "gmacko-relay · staging",
                  revision: "f".repeat(64),
                  expiresAt: 1,
                },
              },
    );
    await tracker.confirm();
    await tracker.lookup(view.mergeSha.toUpperCase());
    await tracker.request();
    expect(sent).toEqual(["lookup", "prepare"]);
    const shown = releasePresentation(tracker.snapshot(), mSource).confirm!.rows.flat();
    for (const value of ["relay_release_request", view.planDigest, "upload", "machine-1"]) {
      expect(shown).toContain(value);
    }

    tracker.cancel();
    expect(tracker.snapshot()).toMatchObject({ phase: "ready", view });
    await tracker.request();
    expect(sent.splice(2)).toEqual(["prepare"]);

    // The client can lose the machine's answer too. Then nobody knows whether it was sent.
    await Promise.all([tracker.confirm(), tracker.confirm()]);
    expect(tracker.snapshot().phase).toBe("unknown");
    await tracker.confirm();
    expect(sent).toEqual(["lookup", "prepare", "confirm"]);

    // A check that fails too settles nothing.
    answer = new Error("offline");
    await tracker.refresh();
    expect(tracker.snapshot()).toMatchObject({ phase: "unknown", operationId: view.operationId });
    // Nor does a conflicting answer, or a failed check after one.
    readAnswer = found({ ...view, planDigest: `sha256:${"9".repeat(64)}` });
    await tracker.refresh();
    expect(tracker.snapshot()).toMatchObject({ phase: "stale", unsettled: true });
    readAnswer = new Error("offline");
    await tracker.refresh();
    expect(tracker.snapshot()).toMatchObject({ phase: "unknown", operationId: view.operationId });
    tracker.reset();
    expect(tracker.snapshot()).toEqual({ phase: "idle" });
    await tracker.lookup(view.operationId);
    expect(tracker.snapshot().phase).toBe("unknown");
    tracker.reset();

    // The machine's own explanation means it sent nothing, so the plan can be requested again.
    answer = new RelayEnrollmentError({ reason: "confirmAgain" });
    await tracker.lookup(view.mergeSha);
    await tracker.request();
    await tracker.confirm();
    expect(tracker.snapshot()).toMatchObject({ phase: "failed", view });
    expect(releasePresentation(tracker.snapshot(), mSource).canRequest).toBe(true);

    // Unless the plan was already requested, which asking again can't get past.
    answer = new RelayEnrollmentError({ reason: "alreadyRequested" });
    await tracker.request();
    await tracker.confirm();
    expect(tracker.snapshot()).toMatchObject({ phase: "failed", view });
    expect(releasePresentation(tracker.snapshot(), mSource).canRequest).toBe(false);

    // Or it says an earlier copy was already sent.
    await tracker.lookup(view.mergeSha);
    answer = new RelayEnrollmentError({ reason: "alreadySent" });
    await tracker.request();
    await tracker.confirm();
    expect(tracker.snapshot()).toMatchObject({ phase: "unknown", operationId: view.operationId });
  });

  it("shows unknown while the machine has an unanswered write, with no way to resend", async () => {
    const view = release("4");
    const { tracker } = tracked(() => found(view, false, true));
    await tracker.lookup(view.mergeSha);
    expect(tracker.snapshot()).toMatchObject({ phase: "unknown", view });
    expect(releasePresentation(tracker.snapshot(), mSource).canRequest).toBe(false);
  });

  it("credits Runway when it reports that nothing was requested", async () => {
    const view = release("5");
    const { tracker } = tracked(() => ({ ...found(view), nothingRequested: true }));
    await tracker.lookup(view.operationId);
    expect(releasePresentation(tracker.snapshot(), mSource).notice).toContain(
      "Runway reports that nothing was requested",
    );
  });

  it("shows a rollback as being checked until Verify confirms it, then what it restored", async () => {
    const rollback: GmackoReleaseView = {
      ...release("6"),
      operationId: `operation:relay-${"6".repeat(64)}:rollback:1`,
      leg: "rollback",
      decision: "pending",
    };
    let current = rollback;
    const { tracker } = tracked(() => found(current));
    const shown = () => {
      const ui = releasePresentation(tracker.snapshot(), mSource);
      return [ui.notice, ...ui.rows.flat()].join("\n");
    };
    await tracker.lookup(rollback.operationId);
    expect(shown()).toContain("Verify is still checking");
    expect(shown()).toContain("Still being checked");
    // A later read at the same revision has a new time and may add a field. Neither is a conflict.
    current = { ...rollback, observedAt: 2, compatible: true };
    await tracker.refresh();
    expect(tracker.snapshot().phase).toBe("ready");
    expect(shown()).toContain("The older version can be restored");
    expect(shown()).not.toContain("still checking");
    const ids = { deploymentId: "deployment-1", versionId: "version-1" };
    current = { ...current, ...ids, revision: 3, decision: "approved", execution: "healthy" };
    await tracker.refresh();
    expect(shown()).toContain("Version ID, as the Portal reported it\nversion-1");
    current = { ...current, versionId: "version-2" };
    await tracker.refresh();
    expect(tracker.snapshot().phase).toBe("stale");
  });

  it("warns that T3 can't check a rollback's IDs before a person confirms them", () => {
    const { confirm } = releasePresentation(
      {
        phase: "confirm",
        confirmation: {
          id: "one",
          tool: "relay_rollback_request",
          effect: "destructive",
          values: [
            { name: "deploymentId", value: "deployment-1" },
            { name: "versionId", value: "version-1" },
          ],
          operationId: null,
          mergeSha: null,
          machineId: "machine-1",
          target: "gmacko-relay · staging",
          revision: "f".repeat(64),
          expiresAt: 1,
        },
      },
      mSource,
    );
    expect(confirm!.rows.flat()).toEqual(expect.arrayContaining(["deployment-1", "version-1"]));
    expect(confirm!.note).toContain("can't check which version these IDs name");
  });

  it("drops an older revision and copies a review ID only while a fresh read still returns it", async () => {
    const view = release("2");
    const reviewRequestId = `rwc_${"3".repeat(64)}`;
    const pending = { ...view, decision: "pending", reviewRequestId } as const;
    let current: GmackoReleaseView = pending;
    const { tracker } = tracked(() => found(current));
    const copied: string[] = [];
    tracker.subscribe(() => {});
    await tracker.lookup(view.operationId);
    expect(releasePresentation(tracker.snapshot(), mSource).review).toMatchObject({
      id: reviewRequestId,
      help: expect.stringContaining("Gmacko Staging"),
    });
    const production = { ...pending, stage: "production" } as const;
    expect(
      releasePresentation({ phase: "ready", view: production }, mSource).review!.help,
    ).not.toContain("Staging");
    await tracker.copyReviewId((id) => copied.push(id));
    expect(copied).toEqual([reviewRequestId]);
    current = { ...view, revision: 3, decision: "denied" };
    await tracker.copyReviewId((id) => copied.push(id));
    expect(copied).toEqual([reviewRequestId]);
    current = pending;
    await tracker.refresh();
    expect(tracker.snapshot()).toEqual({ phase: "stale", operationId: view.operationId });
    // A person can start over instead of staying stuck on the conflict.
    tracker.reset();
    await tracker.lookup(view.operationId);
    expect(tracker.snapshot().phase).toBe("ready");
  });
});
