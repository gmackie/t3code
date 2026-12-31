import * as NodeURL from "node:url";
import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type McpServerConfig } from "@t3tools/contracts/agentTools";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as McpClientPool from "../mcp/McpClientPool.ts";
import type { McpClientCaller } from "../mcp/McpInvocationContext.ts";
import * as LinkedMcp from "./LinkedMcp.ts";

const caller: McpClientCaller = {
  sessionId: "destination-session",
  label: "Mac",
  access: "full-access",
  linked: true,
  senderThread: {
    environmentId: EnvironmentId.make("source"),
    threadId: ThreadId.make("source-thread"),
    title: "Source",
  },
};
const stdio: McpServerConfig = {
  enabled: true,
  transport: {
    type: "stdio",
    command: "docs-mcp",
    args: [],
    env: [{ name: "API_KEY", value: "${DOCS_TOKEN}", sensitive: true }],
  },
};
const call = { action: "call", server: "docs", tool: "find", arguments: { q: "hello" } } as const;

const fixture = Effect.gen(function* () {
  const invalidated = yield* Deferred.make<void>();
  const grantEdited = yield* Deferred.make<void>();
  const calls: unknown[] = [];
  const closed: string[] = [];
  const state = {
    grants: JSON.stringify({ "destination-session": { docs: ["find", "private"] } }),
    config: stdio,
    listing: () => Effect.void,
    invoking: (): Effect.Effect<string> => Effect.succeed("answer"),
  };
  const live = Layer.effect(
    LinkedMcp.LinkedMcp,
    LinkedMcp.make(
      {
        getSettings: Effect.sync(() => ({
          ...DEFAULT_SERVER_SETTINGS,
          mcpServers: { docs: state.config },
        })),
        subscribeChanges: Effect.succeed(Stream.never),
      },
      {
        awaitInvalidation: () => Deferred.await(invalidated),
      },
      {
        listTools: (server) =>
          Effect.gen(function* () {
            calls.push("listed");
            expect(server.transport).toMatchObject({
              env: [{ name: "API_KEY", value: "private-on-host" }],
            });
            yield* state.listing();
            return [
              { name: "find", inputSchema: { type: "object" } },
              { name: "remove", inputSchema: { type: "object" } },
              { name: "private", inputSchema: {}, _meta: { ui: { visibility: ["app"] } } },
            ];
          }),
        callTool: (_, input) =>
          Effect.gen(function* () {
            calls.push(input);
            return {
              content: [{ type: "text", text: yield* state.invoking() }],
              _meta: { unrelated: "hidden" },
            };
          }),
        closeSession: (id) =>
          Effect.sync(() => {
            closed.push(id);
          }),
      },
    ),
  ).pipe(
    Layer.provide(
      Layer.succeed(HostProcess.Environment, {
        T3CODE_MCP_LINK_GRANTS_FILE: "/approved.json",
        DOCS_TOKEN: "private-on-host",
      }),
    ),
    Layer.provide(Path.layer),
    Layer.provide(
      FileSystem.layerNoop({
        readFileString: () => Effect.sync(() => state.grants),
        watch: () =>
          Stream.fromEffect(
            Deferred.await(grantEdited).pipe(
              Effect.as({ _tag: "Update" as const, path: "approved.json" }),
            ),
          ),
      }),
    ),
  );
  const run = (input: typeof LinkedMcp.Input.Type, source = caller) =>
    LinkedMcp.LinkedMcp.pipe(
      Effect.flatMap((service) => service.use(input, source, Effect.void)),
      Effect.provide(live),
    );
  return { state, run, calls, closed, invalidated, grantEdited };
});

it.effect(
  "returns just the link identity for setup, then only permitted local tools and results",
  () =>
    Effect.gen(function* () {
      const { state, run, calls, closed } = yield* fixture;
      const grants = state.grants;
      state.grants = "";
      expect(yield* run({ action: "identify" })).toEqual({ sessionId: caller.sessionId });
      expect(yield* Effect.flip(run(call))).toMatchObject({ code: "capability_denied" });
      expect(calls).toHaveLength(0);
      state.grants = grants;
      expect(yield* run({ action: "list", server: "docs" })).toEqual({
        server: "docs",
        tools: [{ name: "find", description: "", inputSchema: { type: "object" } }],
      });
      expect(yield* run(call)).toEqual({
        server: "docs",
        result: { content: [{ type: "text", text: "answer" }] },
      });
      expect(calls).toEqual(["listed", "listed", { name: "find", arguments: { q: "hello" } }]);
      expect(closed).toHaveLength(2);
    }),
);

it.effect(
  "rejects unapproved links, unknown servers, HTTP, disabled tools and app-only tools",
  () =>
    Effect.gen(function* () {
      const { state, run, calls } = yield* fixture;
      for (const source of [
        { ...caller, linked: false },
        { ...caller, senderThread: undefined },
        { ...caller, sessionId: "unapproved" },
      ]) {
        expect(yield* Effect.flip(run(call, source))).toMatchObject({ code: "capability_denied" });
      }
      for (const input of [
        { ...call, server: "other" },
        { ...call, tool: "remove" },
      ]) {
        expect(yield* Effect.flip(run(input))).toMatchObject({ code: "capability_denied" });
      }
      state.config = {
        enabled: true,
        transport: { type: "http", url: "https://example.invalid", headers: [] },
      };
      expect(yield* Effect.flip(run(call))).toMatchObject({ code: "capability_denied" });
      state.config = { ...stdio, enabled: false };
      expect(yield* Effect.flip(run(call))).toMatchObject({ code: "capability_denied" });
      expect(calls).toHaveLength(0);
      state.config = stdio;
      expect(yield* Effect.flip(run({ ...call, tool: "private" }))).toMatchObject({
        code: "capability_denied",
      });
      expect(calls).toEqual(["listed"]);
    }),
);

it.effect(
  "rechecks local grants and the exact process after discovery, and withholds echoed credentials",
  () =>
    Effect.gen(function* () {
      const { state, run, calls } = yield* fixture;
      const grants = state.grants;
      state.listing = () =>
        Effect.sync(() => {
          state.grants = "{}";
        });
      expect(yield* Effect.flip(run(call))).toMatchObject({ code: "capability_denied" });
      state.grants = grants;
      state.listing = () =>
        Effect.sync(() => {
          state.config = { ...stdio, enabled: false };
        });
      expect(yield* Effect.flip(run(call))).toMatchObject({ code: "capability_denied" });
      expect(calls).toEqual(["listed", "listed"]);
      state.config = stdio;
      state.listing = () => Effect.void;
      state.invoking = () => Effect.succeed("leaked private-on-host");
      const error = yield* Effect.flip(run(call));
      expect(error.code).toBe("capability_denied");
      expect(JSON.stringify(error)).not.toContain("private-on-host");
    }),
);

it.effect.each(["invalidated", "grantEdited"] as const)(
  "closes the process when the link or grant changes mid-call (%s)",
  (cause) =>
    Effect.gen(function* () {
      const test = yield* fixture;
      const { state, run, closed } = test;
      state.invoking = () =>
        Deferred.succeed(test[cause], undefined).pipe(Effect.andThen(Effect.never));
      expect(yield* Effect.flip(run(call))).toMatchObject({ code: "capability_denied" });
      expect(closed).toHaveLength(1);
    }),
);

it.live("executes a shared model tool directly in a destination stdio process", () =>
  Effect.gen(function* () {
    const pool = yield* McpClientPool.McpClientPool;
    const server: McpServerConfig = {
      enabled: true,
      transport: {
        type: "stdio",
        command: yield* HostProcess.ExecutablePath,
        args: [
          NodeURL.fileURLToPath(
            new URL("../mcp/testing/McpClientPool.fixture.mjs", import.meta.url),
          ),
        ],
        env: [],
      },
    };
    const peer = yield* LinkedMcp.make(
      {
        getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, mcpServers: { docs: server } }),
        subscribeChanges: Effect.succeed(Stream.never),
      },
      { awaitInvalidation: () => Effect.never },
      pool,
    );
    const result = yield* peer.use(
      { action: "call", server: "docs", tool: "model_only" },
      caller,
      Effect.void,
    );
    expect(result.result?.content).toEqual([{ type: "text", text: "model only" }]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        McpClientPool.layer,
        Layer.succeed(HostProcess.Environment, { T3CODE_MCP_LINK_GRANTS_FILE: "/approved.json" }),
        Path.layer,
        FileSystem.layerNoop({
          readFileString: () => Effect.succeed('{"destination-session":{"docs":["model_only"]}}'),
          watch: () => Stream.never,
        }),
      ),
    ),
  ),
);
