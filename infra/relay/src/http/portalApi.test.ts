import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { RelayApi, type RelayPortalMachineRequest } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { portalFixture } from "../portal/portalTestFixture.ts";
import { PortalGrant } from "../portal/PortalGrant.ts";
import { accountPortal, layerPortalApi, machinePortal } from "./portalApi.ts";

const endpoint = "https://mcp.gmac.io/mcp";
const cloudUserId = "alice";
const list = { cloudUserId, action: "list" } as const;
const fixture = Effect.gen(function* () {
  const tools = [
    "portal_status",
    "portal_search_tools",
    "portal_describe",
    "portal_call",
    "code_mode",
    "portal_grant_revoke",
    "portal_environment_route",
    "portal_connection_update",
  ].map((name) => ({
    name,
    inputSchema: {
      properties: name === "portal_connection_update" ? { tool: { type: "string" } } : {},
    },
  }));
  const status = {
    endpoint,
    activity: [],
    grants: [
      { id: "grant-1", clientId: "self", revoked: false },
      { id: "grant-2", clientId: "other", revoked: false },
    ],
    environments: [],
    credential: "sensitive",
    connections: [
      { id: "mail", label: "Mail", enabled: true, tools: ["read", "send"], pausedTools: ["send"] },
    ],
    canManageEnvironments: true,
  };
  const { portal: grant, calls, catalog, start } = yield* portalFixture;
  catalog.tools = tools;
  catalog.status = status;
  const { receipt } = yield* grant.callback(yield* start);
  const { version } = yield* accountPortal(grant, cloudUserId, { action: "finish", receipt });
  if (!version) return yield* Effect.die("Expected a portal grant");
  const active = new Set(["desktop"]);
  const machine = (id: string, request: RelayPortalMachineRequest, key = id, path = id) =>
    machinePortal(
      grant,
      {
        getForUser: ({ userId, environmentId }) =>
          Effect.succeed(
            userId === cloudUserId && active.has(environmentId)
              ? {
                  environmentId: EnvironmentId.make(environmentId),
                  environmentPublicKey: environmentId,
                  label: environmentId,
                  endpoint: {
                    httpBaseUrl: "https://example.test",
                    wsBaseUrl: "wss://example.test/ws",
                    providerKind: "t3_relay",
                  },
                  linkedAt: "2026-12-19T00:00:00Z",
                  updatedAt: "2026-12-19T00:00:00Z",
                }
              : null,
          ),
      },
      { environmentId: id, environmentPublicKey: key },
      path,
      request,
    );
  return { active, machine, grant, tools, calls, version, catalog };
});

it.effect(
  "shares a single grant with existing and later links, rechecking each call and revocation",
  () =>
    Effect.gen(function* () {
      const { active, machine, grant, calls, version } = yield* fixture;
      const call = {
        cloudUserId,
        version,
        action: "call",
        name: "portal_call",
        arguments: { tool: "read" },
      } as const;

      const first = yield* machine("desktop", list);
      expect(first.version).toBe(version);
      expect("tools" in first && first.tools.map((tool) => tool.name)).toEqual([
        "portal_search_tools",
        "portal_describe",
        "portal_call",
        "code_mode",
      ]);
      expect(yield* Effect.isFailure(machine("laptop", list))).toBe(true);
      active.add("laptop");
      expect(yield* machine("laptop", list)).toEqual(first);
      expect(yield* machine("laptop", call)).toMatchObject({ version, result: { content: [] } });
      active.delete("desktop");
      for (const forbidden of [
        machine("desktop", call),
        machine("laptop", call, "other"),
        machine("desktop", call, "laptop", "laptop"),
        machine("laptop", { ...list, cloudUserId: "bob" }),
        machine("laptop", { ...call, version: "stale" }),
        machine("laptop", { ...call, name: "portal_grant_revoke" }),
        machine("laptop", { ...call, name: "portal_connection_update" }),
        machine("laptop", { ...call, name: "portal_environment_route" }),
      ])
        expect(yield* Effect.isFailure(forbidden)).toBe(true);
      yield* accountPortal(grant, cloudUserId, { action: "disconnect", version });
      expect(yield* machine("laptop", list)).toEqual({ version: null });
      expect(yield* Effect.isFailure(machine("laptop", call))).toBe(true);
      expect(calls).toHaveLength(3);
    }),
);

it.effect(
  "distinguishes revocation at the portal from an outage without losing the sign-out action",
  () =>
    Effect.gen(function* () {
      const { grant, version, catalog } = yield* fixture;
      const read = accountPortal(grant, cloudUserId, { action: "status" });
      expect(yield* read).toEqual({ version, access: "active" });
      catalog.tools = [];
      expect(yield* read).toEqual({ version, access: "restricted" });
      catalog.tools = [{ fake: "unexpected response" }];
      expect(yield* read).toEqual({ version, access: "unknown" });
      yield* accountPortal(grant, cloudUserId, { action: "disconnect", version });
      expect(yield* read).toEqual({ version: null });
    }),
);

it.effect(
  "uses current portal capabilities for account changes and only returns reviewed status fields",
  () =>
    Effect.gen(function* () {
      const { grant, tools, calls, version } = yield* fixture;
      const input = { endpoint, action: "tool", id: "mail", tool: "send", enabled: false } as const;
      const update = accountPortal(grant, cloudUserId, { action: "manage", version, input });
      const result = yield* update;
      expect(result).toMatchObject({
        version,
        portal: {
          grants: [{ id: "grant-2", clientId: "other", revoked: false }],
          canManageTools: true,
          canManageEnvironments: false,
          connections: [{ pausedTools: ["send"] }],
        },
      });
      expect(result).not.toHaveProperty("portal.credential");
      expect(calls[1]).toMatchObject({
        method: "tools/call",
        params: {
          name: "portal_connection_update",
          arguments: { id: "mail", tool: "send", enabled: false },
        },
      });
      expect(calls[2]).toMatchObject({ params: { name: "portal_status" } });
      expect(
        yield* Effect.isFailure(
          accountPortal(grant, cloudUserId, {
            action: "manage",
            version,
            input: { action: "revoke", endpoint, id: "grant-1" },
          }),
        ),
      ).toBe(true);
      tools.pop();
      expect(yield* Effect.isFailure(update)).toBe(true);
      expect(
        yield* Effect.isFailure(
          accountPortal(grant, cloudUserId, {
            action: "manage",
            version,
            input: { ...input, endpoint: "https://other.test/mcp" },
          }),
        ),
      ).toBe(true);
      expect(calls).toHaveLength(5);
    }),
);

it.effect("lets a linked machine read connection tools and change a tool or connection", () =>
  Effect.gen(function* () {
    const { active, machine, calls, version } = yield* fixture;
    const status = yield* machine("desktop", { cloudUserId, action: "status" });
    expect(status).toEqual({
      version,
      canManageTools: true,
      connections: [
        {
          id: "mail",
          label: "Mail",
          enabled: true,
          tools: ["read", "send"],
          pausedTools: ["send"],
        },
      ],
    });
    const change = { cloudUserId, action: "tool", version, id: "mail", tool: "send" } as const;
    yield* machine("desktop", { ...change, enabled: true });
    expect(calls.at(-2)).toMatchObject({
      params: {
        name: "portal_connection_update",
        arguments: { id: "mail", tool: "send", enabled: true },
      },
    });
    expect(calls.at(-1)).toMatchObject({ params: { name: "portal_status" } });
    // This portal cannot start a connection with reads, so only an all-tools change gets through.
    const connection = { cloudUserId, action: "connection", version, id: "mail" } as const;
    yield* machine("desktop", { ...connection, enabled: true });
    expect(calls.at(-2)).toMatchObject({ params: { name: "portal_connection_update" } });
    expect(calls.at(-2)).toHaveProperty("params.arguments", { id: "mail", enabled: true });
    const before = calls.length;
    active.delete("desktop");
    for (const forbidden of [
      machine("desktop", { ...connection, enabled: false }),
      machine("desktop", { ...change, enabled: false }),
      machine("desktop", { cloudUserId, action: "status" }),
      machine("laptop", { ...change, enabled: false }),
    ])
      expect(yield* Effect.isFailure(forbidden)).toBe(true);
    active.add("desktop");
    expect(
      yield* Effect.isFailure(machine("desktop", { ...change, version: "stale", enabled: false })),
    ).toBe(true);
    expect(calls).toHaveLength(before);
  }),
);

// The HTTP handler runs in a separate runtime. Both sides must use the same clock.
it.live(
  "ends the consent form redirect chain and returns a single-use receipt to the initiating app",
  () =>
    Effect.gen(function* () {
      const { portal, start } = yield* portalFixture;
      const attempt = yield* start;
      const handlers = layerPortalApi.pipe(Layer.provide(Layer.succeed(PortalGrant, portal)));
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.portalCallback)).pipe(
              Layer.provide(handlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (app) => Effect.promise(() => app.dispose()),
      );
      const request = (query: string) =>
        Effect.promise(() =>
          app.handler(new Request("https://relay.test/v1/portal/callback?" + query)),
        );
      const query = new URLSearchParams(attempt).toString();
      for (const invalid of [
        query + "&error=denied",
        query + "&code=duplicate",
        query + "&state=duplicate",
        query.replace("gmac.io", "other.test"),
        "state=state",
      ]) {
        const failure = yield* request(invalid);
        expect(failure.status).toBe(400);
        expect(failure.headers.has("location")).toBe(false);
        expect(yield* Effect.promise(() => failure.text())).not.toContain(attempt.code);
      }
      const page = yield* request(query);
      expect(page.status).toBe(200);
      expect(page.headers.has("location")).toBe(false);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect(page.headers.get("cache-control")).toBe("no-store");
      expect(page.headers.get("referrer-policy")).toBe("no-referrer");
      const csp = page.headers.get("content-security-policy");
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("base-uri 'none'");
      const html = yield* Effect.promise(() => page.text());
      expect(html).not.toContain(attempt.code);
      expect(html).not.toContain(attempt.state);
      const nonce = /<script nonce="([^"]+)">/u.exec(html)?.[1];
      expect(nonce).toBeTruthy();
      expect(csp).toContain(`script-src 'nonce-${nonce}'`);
      const links = Array.from(html.matchAll(/href="([^"]+)"/gu), (match) => match[1]);
      expect(links).toEqual([
        expect.stringMatching(/^t3code-gmacko:\/\/callback\?receipt=[\w-]{43}$/u),
      ]);
      const receipt = new URL(links[0]!).searchParams.get("receipt")!;
      expect((yield* request(query)).status).toBe(400);
      expect(
        (yield* accountPortal(portal, cloudUserId, { action: "finish", receipt })).version,
      ).toBeTruthy();
      expect(
        (yield* Effect.flip(accountPortal(portal, cloudUserId, { action: "finish", receipt })))
          .reason,
      ).toBe("expired");
    }).pipe(Effect.scoped),
);
