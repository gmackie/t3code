import { expect, it } from "@effect/vitest";
import { type McpServerConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Settings from "../serverSettings.ts";
import * as GmackoPortalAdmin from "./GmackoPortalAdmin.ts";
import * as McpClientPool from "./McpClientPool.ts";

const endpoint = "https://portal.example/mcp";

it.effect(
  "binds portal administration to the enabled environment account, live catalog and requested scopes",
  () =>
    Effect.gen(function* () {
      const scopes = ["portal:read", "portal:call"];
      const config: McpServerConfig = {
        enabled: true,
        transport: { type: "http", url: endpoint, headers: [], auth: { type: "oauth", scopes } },
      };
      const settings = yield* Settings.ServerSettingsService;
      const select = (enabled: boolean) =>
        settings.updateSettings({
          mcpServers: { gmacko: { ...config, enabled } },
        });
      const names = ["portal_status", "portal_environment_update", "portal_grant_revoke"];
      const calls: unknown[] = [];
      const status = {
        endpoint,
        connections: [
          {
            id: "inbox",
            label: "Inbox",
            enabled: false,
            tools: ["read", "send", "delete"],
            effects: { read: "read", send: "write", delete: "destructive" },
            manageUrl: "https://unknown.invalid",
          },
        ],
        environments: [],
        activity: [],
        grants: [],
        credential: "private",
        canManageConnections: true,
      };
      let supportsReadStart = false;
      let writeFailed = false;
      let changeOnList = false;
      const deps = Layer.merge(
        Layer.succeed(Settings.ServerSettingsService, settings),
        Layer.succeed(McpClientPool.McpClientPool, {
          toolsRevision: () => 0,
          closeServer: () => Effect.void,
          closeSession: () => Effect.void,
          readResource: () => Effect.die("No resource reads"),
          listTools: () =>
            Effect.gen(function* () {
              if (changeOnList) yield* select(false).pipe(Effect.orDie);
              return names.map((name) => ({
                name,
                inputSchema: {
                  type: "object",
                  properties:
                    name === "portal_connection_update" && supportsReadStart
                      ? { startWithReads: { type: "boolean" } }
                      : {},
                },
              }));
            }),
          callTool: (_server, input) =>
            Effect.sync(() => {
              calls.push(input);
              return input.name === "portal_status"
                ? { structuredContent: status, content: [] }
                : { isError: writeFailed, content: [], structuredContent: input.arguments };
            }),
        }),
      );
      yield* Effect.gen(function* () {
        const admin = yield* GmackoPortalAdmin.GmackoPortalAdmin;
        const change = { endpoint, action: "connection", id: "inbox", enabled: true } as const;
        const read = admin.manage({ endpoint, action: "status" });
        expect(
          yield* Effect.isFailure(
            admin.manage({ ...change, endpoint: "https://elsewhere.invalid/mcp" }),
          ),
        ).toBe(true);
        yield* select(false);
        expect(yield* Effect.isFailure(read)).toBe(true);
        yield* select(true);
        expect(yield* Effect.isFailure(admin.manage(change))).toBe(true);
        expect(calls).toEqual([]);
        const view = yield* read;
        expect(view.canManageConnections).toBe(false);
        expect(view.canManageEnvironments).toBe(false);
        expect(view.canRevoke).toBe(false);
        expect(view).not.toHaveProperty("credential");
        expect(view.connections[0]).not.toHaveProperty("manageUrl");
        scopes.push("portal:manage");
        yield* select(true);
        expect(yield* Effect.isFailure(admin.manage(change))).toBe(true);
        names.push("portal_connection_update");
        const unsupported = yield* Effect.flip(admin.manage(change));
        expect(unsupported.detail).toContain("read-only");
        expect(calls).toEqual([{ name: "portal_status", arguments: {} }]);
        yield* admin.manage({ ...change, enabled: false });
        supportsReadStart = true;
        expect(yield* admin.manage(change)).toMatchObject({
          canManageConnections: true,
          canRevoke: true,
        });
        expect(calls).toEqual([
          { name: "portal_status", arguments: {} },
          { name: "portal_connection_update", arguments: { id: "inbox", enabled: false } },
          { name: "portal_status", arguments: {} },
          {
            name: "portal_connection_update",
            arguments: { id: "inbox", enabled: true, startWithReads: true },
          },
          { name: "portal_status", arguments: {} },
        ]);
        writeFailed = true;
        expect(yield* Effect.isFailure(admin.manage(change))).toBe(true);
        expect(calls.slice(5)).toEqual([
          {
            name: "portal_connection_update",
            arguments: { id: "inbox", enabled: true, startWithReads: true },
          },
        ]);
        status.endpoint = "https://other.example/mcp";
        expect(yield* Effect.isFailure(read)).toBe(true);
        changeOnList = true;
        expect(yield* Effect.isFailure(admin.manage(change))).toBe(true);
        expect(calls).toHaveLength(7);
      }).pipe(Effect.provide(GmackoPortalAdmin.layer.pipe(Layer.provide(deps))));
    }).pipe(Effect.provide(Settings.layerTest())),
);
