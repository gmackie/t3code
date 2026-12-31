import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { v2ShellSnapshot, v2ThreadShell } from "../src/state/orchestrationV2TestFixtures.ts";
import * as Story from "../testkit/story/Story.ts";

const { Commands, Connection, Onboarding, Shell } = Story;
const { CACHED_SEQUENCE, HTTP_SEQUENCE } = Shell;

const DESCRIPTOR_PATH = "/.well-known/t3/environment";

const PR_LINK: ThreadPullRequestLink = {
  host: "github.com",
  repository: "pingdotgg/t3code",
  number: 1,
  url: "https://github.com/pingdotgg/t3code/pull/1",
  source: "agent",
  linkedAt: "2026-06-20T00:00:00.000Z",
  snapshot: null,
  stack: null,
};

describe("Spec: GMACKO fork behavior on the client runtime", () => {
  it.effect("scopes the GMACKO portal and browser tab commands to the target's grants", () => {
    const target = Commands.host("target", { label: "Target Host" });
    const other = Commands.host("other", { label: "Other Host" });
    return Story.make({ name: "fork-command-permissions", hosts: [target, other] })(
      Commands.connect(target),
      Commands.connect(other),
      Commands.grant(target, [AuthOrchestrationOperateScope]),
      Commands.grant(other, [AuthOrchestrationReadScope]),

      Commands.expectAllowed(target, WS_METHODS.serverRunBrowserTabsAction, { memoized: true }),
      Commands.expectDenied(other, WS_METHODS.serverRunBrowserTabsAction),
      Commands.expectDenied(target, WS_METHODS.agentToolsGmackoPortal, {
        requiredPermission: AuthProvidersManageScope,
      }),

      Commands.grant(target, [AuthProvidersManageScope]),
      Commands.expectAllowed(target, WS_METHODS.agentToolsGmackoPortal),
      Commands.expectDenied(target, WS_METHODS.serverRunBrowserTabsAction),
      Commands.expectDenied(other, WS_METHODS.agentToolsGmackoPortal),
    );
  });

  it.effect.each(["primary", "bearer", "ssh"] as const)(
    "connects a %s host with the descriptor its authorization read",
    (mode) => {
      const box = Story.Host.define("env-descriptor", {
        label: "Fresh host",
        httpBaseUrl: "https://descriptor.example.test",
        acceptedBearerTokens: ["token"],
      });
      return Story.make({ name: `fork-descriptor-reuse-${mode}`, hosts: [box] })(
        ...(mode === "primary"
          ? [Story.Client.setPlatformPrimary(box, { bearerToken: "token" })]
          : mode === "bearer"
            ? [Story.Client.registerBearer(box, { bearerToken: "token" })]
            : [
                Onboarding.configureSsh(box, {
                  provision: { label: "Fresh host", bearerToken: "token" },
                  prepare: { firstAttemptBearerToken: "token" },
                }),
                Onboarding.registerSsh(),
              ]),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        // A second read here would add a round trip to every connection.
        Connection.expectTransport(box, { httpRequests: { pathname: DESCRIPTOR_PATH, count: 1 } }),
      );
    },
  );

  it.effect.each([
    { name: "older protocol", patch: { orchestrationProtocolVersion: 1 }, reason: "unsupported" },
    {
      name: "newer protocol",
      patch: { orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1 },
      reason: "unsupported",
    },
    {
      name: "different environment",
      patch: { environmentId: EnvironmentId.make("wrong-host") },
      reason: "configuration",
    },
  ] as const)("blocks a primary host whose descriptor has a $name", ({ patch, reason }) => {
    const box = Story.Host.define("env-descriptor-blocked", {
      label: "Host",
      httpBaseUrl: "https://blocked.example.test",
      acceptedBearerTokens: ["token"],
    });
    return Story.make({ name: "fork-descriptor-rejected", hosts: [box] })(
      Story.Client.setPlatformPrimary(box, { bearerToken: "token" }),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.Host.configure(box, "changes its descriptor", (host) => {
        host.descriptor = { ...host.descriptor, ...patch };
      }),
      Connection.remember(box),
      Story.Host.dropSockets(box, { code: 1012 }),
      Story.Client.awaitPhase(box, "backoff"),
      Story.Client.retryNow(box),
      Story.Client.awaitPhase(box, "blocked"),
      reason === "unsupported"
        ? Connection.expectEntry(box, { unsupported: true })
        : Connection.expectState(box, { failure: { tag: "ConnectionBlockedError", reason } }),
      Connection.expectTransport(box, { socketCountUnchanged: true }),
    );
  });

  it.effect.each([true, false])(
    "resumes shell state across replacement sessions (HTTP available: %s)",
    (httpAvailable) => {
      const box = Shell.box("env-shell-resume");
      const first = httpAvailable ? HTTP_SEQUENCE : 10;
      return Story.make({
        name: `fork-shell-resume-${httpAvailable ? "http" : "socket"}`,
        hosts: [box],
        // Without a verified origin, a disk cache always needs an authoritative refresh.
        seedStorage: (storage) => Shell.seedCache(storage, box, CACHED_SEQUENCE),
      })(
        Shell.open(box, { http: httpAvailable ? "snapshot" : { kind: "custom", status: 503 } }),
        httpAvailable
          ? Shell.acceptSub(box, { match: { afterSequence: first } })
          : Shell.acceptSub(box, { without: ["afterSequence"] }),
        ...(httpAvailable ? [] : [Shell.push(box, Shell.snapshot(first))]),
        Shell.push(box, Shell.synced()),
        Shell.expectLive(box, { sequence: first }),
        Shell.push(box, Shell.snapshot(40)),
        Shell.expectLive(box, { sequence: 40 }),

        // Foreground wakeups resubscribe from the applied cursor.
        Story.Network.wakeup("application-active"),
        Shell.acceptSub(box, { match: { afterSequence: 40 } }),
        Shell.push(box, Shell.synced()),
        Shell.expectLive(box, { sequence: 40 }),

        // A replacement socket catches up without downloading the thread list again.
        Shell.reconnect(box, { minGeneration: 2 }),
        Shell.acceptSub(box, { match: { afterSequence: 40 } }),
        Shell.expectSnapshot(box, { status: "synchronizing", sequence: 40 }),
        Shell.push(
          box,
          Shell.threadUpdated(41, { title: "Updated while offline" }),
          Shell.synced(),
        ),
        Shell.expectLive(box, { sequence: 41, threadTitle: "Updated while offline" }),

        // A server whose history was reset replaces the retained state at a lower sequence.
        Shell.reconnect(box, { minGeneration: 3 }),
        Shell.acceptSub(box, { match: { afterSequence: 41 } }),
        Shell.push(box, Shell.snapshot(2, { threads: [] }), Shell.synced()),
        Shell.expectLive(box, { sequence: 2, generationBumped: true }),
        Shell.expectState(box, "keeps no rows from before the reset", (current) => {
          expect(Option.getOrThrow(current.snapshot).threads).toEqual([]);
        }),
        Shell.expectCounts(box, { http: 1 }),
      );
    },
  );

  it.effect("finishes deferred pull request links after a replacement session", () => {
    const box = Shell.box("env-shell-links");
    const threads = Array.from({ length: 200 }, (_, index) => ({
      ...v2ThreadShell,
      id: ThreadId.make(`thread-${index}`),
      pullRequests: [PR_LINK],
    }));
    return Story.make({ name: "fork-shell-deferred-links", hosts: [box] })(
      Shell.open(box, {
        http: {
          kind: "custom",
          snapshot: { ...v2ShellSnapshot, snapshotSequence: HTTP_SEQUENCE, threads },
        },
      }),
      Shell.acceptSub(box, { match: { afterSequence: HTTP_SEQUENCE } }),
      Shell.expectState(box, "links are still loading", (current) => {
        expect(Option.getOrThrow(current.snapshot).threads.at(-1)?.pullRequests).toBeUndefined();
      }),
      Shell.reconnect(box, { minGeneration: 2 }),
      Shell.acceptSub(box, { match: { afterSequence: HTTP_SEQUENCE } }),
      Shell.push(box, Shell.synced()),
      Shell.expectLive(box, { sequence: HTTP_SEQUENCE }),
      Story.advance("1 second"),
      Shell.expectState(box, "every thread has its links", (current) => {
        const links = Option.getOrThrow(current.snapshot).threads.map((each) => each.pullRequests);
        expect(links).toEqual(threads.map(() => [PR_LINK]));
      }),
      Shell.expectCounts(box, { http: 1 }),
    );
  });
});
