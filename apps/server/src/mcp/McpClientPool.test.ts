// oxlint-disable effecttsgo/process-env-in-effect -- This test deliberately verifies inheritance of the real subprocess environment.
// oxlint-disable effecttsgo/node-builtin-import -- The http fixture server uses node:http.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeURL from "node:url";

import { expect, it, vi } from "@effect/vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CancelledNotificationSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { type ResolvedMcpServer, McpServerName } from "@t3tools/contracts/agentTools";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ServerSettingsService } from "../serverSettings.ts";
import * as McpClientPool from "./McpClientPool.ts";
import { expandEnvironmentReferences } from "./mcpEnvironmentReferences.ts";

const FIXTURE = new URL("./testing/McpClientPool.fixture.mjs", import.meta.url);

const fixtureServer = (token = "first"): ResolvedMcpServer => ({
  name: McpServerName.make("fixture"),
  transport: {
    type: "stdio",
    command: process.execPath,
    args: [NodeURL.fileURLToPath(FIXTURE)],
    env: [{ name: "FIXTURE_TOKEN", value: token, sensitive: true }],
  },
});

const whoami = (
  server: ResolvedMcpServer,
  session?: { credentialId: string; cwd: string; threadId?: ThreadId },
) =>
  Effect.gen(function* () {
    const pool = yield* McpClientPool.McpClientPool;
    const result = yield* pool.callTool(server, { name: "whoami", arguments: {} }, session);
    return result.structuredContent as {
      readonly pid: number;
      readonly token: string | null;
      readonly stateHome: string | null;
      readonly uiExtension: { readonly mimeTypes: ReadonlyArray<string> } | null;
    };
  });

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const withPool = <A, E>(effect: Effect.Effect<A, E, McpClientPool.McpClientPool>) =>
  effect.pipe(Effect.provide(McpClientPool.layerWith({ idleTimeout: "1 minute" })));

it.effect("talks to a stdio server with its secrets and the MCP Apps extension", () =>
  withPool(
    Effect.gen(function* () {
      const pool = yield* McpClientPool.McpClientPool;
      const server = fixtureServer();

      const tools = yield* pool.listTools(server);
      expect(tools.map((tool) => tool.name).toSorted()).toEqual(["crash", "model_only", "whoami"]);

      const facts = yield* whoami(server);
      expect(facts.token).toBe("first");
      expect(facts.uiExtension).toEqual({ mimeTypes: ["text/html;profile=mcp-app"] });

      const resource = yield* pool.readResource(server, "ui://fixture/panel");
      expect(resource.contents).toEqual([
        { uri: "ui://fixture/panel", mimeType: "text/html;profile=mcp-app", text: "<p>panel</p>" },
      ]);
    }),
  ),
);

it.effect("shares the server's environment so pool and session copies can share state", () =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.env.XDG_STATE_HOME;
      process.env.XDG_STATE_HOME = "/tmp/t3-pool-state";
      return previous;
    }),
    () =>
      withPool(
        Effect.gen(function* () {
          const facts = yield* whoami(fixtureServer());
          expect(facts.stateHome).toBe("/tmp/t3-pool-state");
        }),
      ),
    (previous) =>
      Effect.sync(() => {
        if (previous === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = previous;
      }),
  ),
);

it.effect("reuses a connection until the server's config changes", () =>
  withPool(
    Effect.gen(function* () {
      const first = yield* whoami(fixtureServer("first"));
      const again = yield* whoami(fixtureServer("first"));
      const rotated = yield* whoami(fixtureServer("rotated"));

      expect(again.pid).toBe(first.pid);
      expect(rotated.pid).not.toBe(first.pid);
      expect(rotated.token).toBe("rotated");
    }),
  ),
);

it.live(
  "isolates portal processes by credential and working directory and leaves panels alone",
  () =>
    withPool(
      Effect.gen(function* () {
        const pool = yield* McpClientPool.McpClientPool;
        const server: ResolvedMcpServer = {
          name: McpServerName.make("scoped"),
          transport: {
            type: "stdio",
            command: process.execPath,
            args: [
              "--input-type=module",
              "-e",
              'process.env.FIXTURE_TOKEN = [process.cwd(), process.env.T3CODE_THREAD_ID].join("|"); await import(process.argv[1]);',
              FIXTURE.href,
            ],
            env: [{ name: "T3CODE_THREAD_ID", value: "configured", sensitive: false }],
          },
        };
        const session = {
          credentialId: "first",
          cwd: import.meta.dirname,
          threadId: ThreadId.make("thread-a"),
        };
        const other = { ...session, credentialId: "second", threadId: ThreadId.make("thread-b") };
        const moved = {
          ...session,
          cwd: NodeURL.fileURLToPath(new URL("./testing", import.meta.url)),
        };
        const first = yield* whoami(server, session);
        const second = yield* whoami(server, other);
        const relocated = yield* whoami(server, moved);
        const panel = yield* whoami(server);
        expect(first.token).toBe(`${session.cwd}|thread-a`);
        expect(second.token).toBe(`${session.cwd}|thread-b`);
        expect(relocated.token).toBe(`${moved.cwd}|thread-a`);
        expect(panel.token).toBe(`${process.cwd()}|configured`);
        expect(new Set([first.pid, second.pid, relocated.pid, panel.pid]).size).toBe(4);
        expect((yield* whoami(server, session)).pid).toBe(first.pid);

        yield* pool.closeSession(session.credentialId);
        expect(isAlive(first.pid)).toBe(false);
        expect(isAlive(relocated.pid)).toBe(false);
        expect((yield* whoami(server, other)).pid).toBe(second.pid);
        expect((yield* whoami(server)).pid).toBe(panel.pid);
      }),
    ),
);

it.effect("closes idle connections and reconnects on the next request", () =>
  withPool(
    Effect.gen(function* () {
      const first = yield* whoami(fixtureServer());
      yield* TestClock.adjust("59 seconds");
      const warm = yield* whoami(fixtureServer());
      yield* TestClock.adjust("61 seconds");
      const cold = yield* whoami(fixtureServer());

      expect(warm.pid).toBe(first.pid);
      expect(cold.pid).not.toBe(first.pid);
      expect(isAlive(first.pid)).toBe(false);
    }),
  ),
);

it.effect("closeServer drops the server's connections", () =>
  withPool(
    Effect.gen(function* () {
      const pool = yield* McpClientPool.McpClientPool;
      const first = yield* whoami(fixtureServer());
      yield* pool.closeServer("fixture");
      const next = yield* whoami(fixtureServer());

      expect(next.pid).not.toBe(first.pid);
      expect(isAlive(first.pid)).toBe(false);
    }),
  ),
);

it.effect("only the configured gmacko transport can request OAuth in portal-only mode", () => {
  const name = McpServerName.make("gmacko");
  const transport = {
    type: "http" as const,
    url: "https://portal.example.test/mcp",
    headers: [],
    auth: { type: "oauth" as const, scopes: ["portal:read", "portal:call"] },
  };
  return Effect.gen(function* () {
    const pool = yield* McpClientPool.McpClientPool;
    expect(yield* Effect.flip(pool.listTools({ name, transport }))).toMatchObject({
      _tag: "McpServerNeedsAuthError",
    });
    for (const other of [
      fixtureServer().transport,
      { ...transport, url: "https://other.example.test/mcp" },
    ]) {
      expect(yield* Effect.flip(pool.listTools({ name, transport: other }))).toMatchObject({
        _tag: "McpClientPoolError",
        operation: "connect",
      });
    }
  }).pipe(
    Effect.provide(
      McpClientPool.layer.pipe(
        Layer.provide(
          ServerSettingsService.layerTest({
            gmackoPortalOnly: true,
            mcpServers: { gmacko: { enabled: true, transport } },
          }),
        ),
      ),
    ),
  );
});

it.live(
  "portal-only mode revokes unapproved processes and limits machine tools to T3 sessions",
  () =>
    Effect.gen(function* () {
      const configured = fixtureServer("${FIXTURE_TOKEN}");
      const [local] = expandEnvironmentReferences([configured], () => "local").servers;
      const session = {
        credentialId: "thread-credential",
        cwd: import.meta.dirname,
        threadId: ThreadId.make("thread"),
      };
      const settingsNow = {
        ...DEFAULT_SERVER_SETTINGS,
        gmackoPortalOnly: true,
        gmackoPortalMachineServers: [configured.name],
        mcpServers: { fixture: { enabled: true, transport: configured.transport } },
      };
      const revoke = yield* Deferred.make<void>();
      const revoked = yield* Deferred.make<void>();
      const restrict = yield* Deferred.make<void>();
      const applied = yield* Deferred.make<void>();
      const changes = Stream.fromEffect(Deferred.await(restrict).pipe(Effect.as(settingsNow))).pipe(
        Stream.concat(Stream.fromEffect(Deferred.succeed(applied, undefined)).pipe(Stream.drain)),
        Stream.concat(
          Stream.fromEffect(
            Deferred.await(revoke).pipe(
              Effect.as({ ...settingsNow, gmackoPortalMachineServers: [] }),
            ),
          ),
        ),
        Stream.concat(Stream.fromEffect(Deferred.succeed(revoked, undefined)).pipe(Stream.drain)),
      );
      const settings = Layer.effect(
        ServerSettingsService,
        Effect.gen(function* () {
          const service = yield* ServerSettingsService;
          return ServerSettingsService.of({
            ...service,
            subscribeChanges: Effect.succeed(changes),
          });
        }),
      ).pipe(Layer.provide(ServerSettingsService.layerTest()));
      yield* Effect.gen(function* () {
        const server = fixtureServer();
        const first = yield* whoami(server);
        yield* Deferred.succeed(restrict, undefined);
        yield* Deferred.await(applied);
        expect(isAlive(first.pid)).toBe(false);
        const stale = yield* Effect.flip(whoami(server));
        expect(stale).toMatchObject({ _tag: "McpClientPoolError", operation: "connect" });
        expect(yield* Effect.isFailure(whoami(local!))).toBe(true);
        expect(yield* Effect.isFailure(whoami(fixtureServer("changed"), session))).toBe(true);
        const live = yield* whoami(local!, session);
        expect(live.token).toBe("local");
        const linked = yield* whoami(local!, {
          credentialId: "linked-mcp:2",
          cwd: import.meta.dirname,
        });
        expect(linked.pid).not.toBe(live.pid);
        yield* Deferred.succeed(revoke, undefined);
        yield* Deferred.await(revoked);
        expect(isAlive(live.pid)).toBe(false);
        expect(isAlive(linked.pid)).toBe(false);
        expect(yield* Effect.isFailure(whoami(local!, session))).toBe(true);
      }).pipe(Effect.provide(McpClientPool.layer.pipe(Layer.provide(settings))));
    }),
);

it.effect("reconnects after the server process dies", () =>
  withPool(
    Effect.gen(function* () {
      const pool = yield* McpClientPool.McpClientPool;
      const first = yield* whoami(fixtureServer());
      const crash = yield* Effect.exit(
        pool.callTool(fixtureServer(), { name: "crash", arguments: {} }),
      );
      const next = yield* whoami(fixtureServer());

      expect(Exit.isFailure(crash)).toBe(true);
      expect(next.pid).not.toBe(first.pid);
    }),
  ),
);

it.effect("reports a server that can't start and retries on the next request", () =>
  withPool(
    Effect.gen(function* () {
      const pool = yield* McpClientPool.McpClientPool;
      const broken: ResolvedMcpServer = {
        name: McpServerName.make("broken"),
        transport: { type: "stdio", command: "t3-missing-mcp-server", args: [], env: [] },
      };

      const error = yield* Effect.flip(pool.listTools(broken));
      expect(error).toMatchObject({
        _tag: "McpClientPoolError",
        server: "broken",
        operation: "connect",
      });
      const again = yield* Effect.flip(pool.listTools(broken));
      expect(again).toMatchObject({ _tag: "McpClientPoolError", operation: "connect" });
    }),
  ),
);

it.effect("stops reconnecting to empty standalone streams while keeping pooled tools usable", () =>
  withPool(
    Effect.gen(function* () {
      const pool = yield* McpClientPool.McpClientPool;
      const server: ResolvedMcpServer = {
        name: McpServerName.make("stateless"),
        transport: { type: "http", url: "https://example.test/mcp", headers: [] },
      };
      let gets = 0;
      using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const request = new Request(url, init);
        if (request.method === "GET") gets++;
        const mcp = new McpServer({ name: "stateless", version: "1.0.0" });
        mcp.registerTool("whoami", {}, async () => ({
          content: [{ type: "text", text: "signed in" }],
        }));
        const transport = new WebStandardStreamableHTTPServerTransport({
          enableJsonResponse: true,
        });
        await mcp.connect(transport as Transport);
        try {
          return await transport.handleRequest(request);
        } finally {
          await mcp.close();
        }
      });

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        yield* pool.listTools(server);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10_000));
        expect(gets).toBe(2);
        const reply = yield* pool.callTool(server, { name: "whoami", arguments: {} });
        expect(reply.content).toEqual([{ type: "text", text: "signed in" }]);
      } finally {
        vi.useRealTimers();
      }
    }),
  ),
);

// A stateless streamable-HTTP MCP server that only answers `Bearer good-token`.
const makeBearerServer = (configure?: (mcp: McpServer) => void) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const http = NodeHttp.createServer((request, response) => {
        if (request.url === "/redirect") {
          response.writeHead(307, { location: "/mcp" }).end();
          return;
        }
        if (request.headers.authorization !== "Bearer good-token") {
          response.writeHead(request.url?.startsWith("/mcp") ? 401 : 404).end();
          return;
        }
        const mcp = new McpServer({ name: "http-fixture", version: "1.0.0" });
        mcp.registerTool("whoami", { description: "Process facts" }, async () => ({
          content: [{ type: "text", text: "signed in" }],
        }));
        configure?.(mcp);
        const transport = new StreamableHTTPServerTransport({});
        response.on("close", () => void transport.close());
        // The SDK's transport classes predate exactOptionalPropertyTypes.
        void mcp
          .connect(transport as Transport)
          .then(() => transport.handleRequest(request, response));
      });
      await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
      return http;
    }),
    (http) => Effect.promise(() => new Promise<void>((resolve) => http.close(() => resolve()))),
  ).pipe(
    Effect.map((http): ResolvedMcpServer => ({
      name: McpServerName.make("remote"),
      transport: {
        type: "http",
        url: `http://127.0.0.1:${(http.address() as NodeNet.AddressInfo).port}/mcp`,
        headers: [],
      },
    })),
  );

const bearerServer = makeBearerServer();

const authProvider = (
  accessToken: string | undefined,
  redirects: Array<string>,
): OAuthClientProvider => ({
  redirectUrl: "http://127.0.0.1/oauth/callback",
  clientMetadata: { redirect_uris: ["http://127.0.0.1/oauth/callback"] },
  clientInformation: () => ({ client_id: "t3-code" }),
  tokens: () => (accessToken ? { access_token: accessToken, token_type: "Bearer" } : undefined),
  saveTokens: () => undefined,
  redirectToAuthorization: (url) => void redirects.push(url.pathname),
  saveCodeVerifier: () => undefined,
  codeVerifier: () => "verifier",
});

const authorizedPool = McpClientPool.layerWith({
  authProvider: () => authProvider("good-token", []),
});

it.live("machine loopback requests stay on the approved destination", () =>
  Effect.gen(function* () {
    const { transport } = yield* bearerServer;
    if (transport.type !== "http") throw new Error("Expected HTTP fixture");
    const local = {
      name: McpServerName.make("local"),
      transport: {
        ...transport,
        headers: [{ name: "Authorization", value: "Bearer good-token", sensitive: true }],
      },
    };
    const redirect = {
      name: McpServerName.make("redirect"),
      transport: { ...local.transport, url: new URL("/redirect", transport.url).href },
    };
    const session = {
      credentialId: "local-session",
      threadId: ThreadId.make("thread"),
      cwd: import.meta.dirname,
    };
    yield* Effect.gen(function* () {
      const pool = yield* McpClientPool.McpClientPool;
      expect(yield* Effect.isFailure(pool.listTools(local))).toBe(true);
      expect((yield* pool.listTools(local, session)).map((tool) => tool.name)).toEqual(["whoami"]);
      expect(yield* Effect.isFailure(pool.listTools(redirect, session))).toBe(true);
      expect(
        yield* Effect.isFailure(
          pool.listTools({ ...local, transport: redirect.transport }, session),
        ),
      ).toBe(true);
      const settings = yield* ServerSettingsService;
      yield* settings.updateSettings({ gmackoPortalMachineServers: [] });
      expect(yield* Effect.isFailure(pool.listTools(local, session))).toBe(true);
    }).pipe(
      Effect.provide(
        McpClientPool.layer.pipe(
          Layer.provideMerge(
            ServerSettingsService.layerTest({
              gmackoPortalOnly: true,
              gmackoPortalMachineServers: [local.name, redirect.name],
              mcpServers: {
                local: { enabled: true, transport: local.transport },
                redirect: { enabled: true, transport: redirect.transport },
              },
            }),
          ),
        ),
      ),
    );
  }),
);

it.live("lists every tool page with descriptions and rejects repeated cursors", () =>
  Effect.gen(function* () {
    let repeat = false;
    const server = yield* makeBearerServer((mcp) => {
      mcp.server.setRequestHandler(ListToolsRequestSchema, ({ params }) => ({
        tools: [
          {
            name: params?.cursor === "more" ? "last" : "first",
            description: "Discovered on this page",
            inputSchema: { type: "object" },
          },
        ],
        ...(repeat || params?.cursor === undefined ? { nextCursor: "more" } : {}),
      }));
    });
    const pool = yield* McpClientPool.McpClientPool;
    const session = { credentialId: "discovery", cwd: import.meta.dirname };
    const tools = yield* pool.listTools(server, session);
    expect(tools.map(({ name, description }) => [name, description])).toEqual([
      ["first", "Discovered on this page"],
      ["last", "Discovered on this page"],
    ]);
    repeat = true;
    expect(yield* Effect.flip(pool.listTools(server, session))).toMatchObject({
      _tag: "McpClientPoolError",
      operation: "listTools",
    });
  }).pipe(Effect.provide(authorizedPool)),
);

it.live.each(["interrupt", "retire"])("cancels an active portal call on %s", (action) =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const server = yield* makeBearerServer((mcp) => {
      mcp.registerTool("wait", {}, async () => {
        started.resolve();
        await finish.promise;
        return { content: [] };
      });
      mcp.server.setNotificationHandler(CancelledNotificationSchema, () => cancelled.resolve());
    });
    const pool = yield* McpClientPool.McpClientPool;
    const session = { credentialId: "interrupt", cwd: import.meta.dirname };
    yield* Effect.gen(function* () {
      using calls = vi.spyOn(Client.prototype, "callTool");
      const call = yield* pool
        .callTool(server, { name: "wait", arguments: {} }, session)
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => started.promise);
      if (action === "retire") {
        yield* pool.closeSession(session.credentialId);
        expect(Exit.isFailure(yield* Fiber.await(call))).toBe(true);
      } else {
        yield* Fiber.interrupt(call);
      }
      expect(calls.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
      if (action === "retire") return;
      yield* Effect.promise(() => cancelled.promise);
      const result = yield* pool.callTool(server, { name: "whoami", arguments: {} }, session);
      expect(result.content).toEqual([{ type: "text", text: "signed in" }]);
    }).pipe(Effect.ensuring(Effect.sync(() => finish.resolve())));
  }).pipe(Effect.provide(authorizedPool)),
);

it.effect("reports an http server that wants a sign-in as needs-auth", () =>
  Effect.gen(function* () {
    const server = yield* bearerServer;
    const error = yield* Effect.flip(
      Effect.gen(function* () {
        const pool = yield* McpClientPool.McpClientPool;
        return yield* pool.listTools(server);
      }).pipe(Effect.provide(McpClientPool.layer)),
    );
    expect(error).toMatchObject({ _tag: "McpServerNeedsAuthError", server: "remote" });
  }),
);

it.effect("signs http requests through the auth provider", () =>
  Effect.gen(function* () {
    const server = yield* bearerServer;
    const redirects: Array<string> = [];
    const signedIn = yield* Effect.gen(function* () {
      const pool = yield* McpClientPool.McpClientPool;
      return yield* pool.callTool(server, { name: "whoami", arguments: {} });
    }).pipe(
      Effect.provide(
        McpClientPool.layerWith({ authProvider: () => authProvider("good-token", redirects) }),
      ),
    );
    expect(signedIn.content).toEqual([{ type: "text", text: "signed in" }]);

    const signedOut = yield* Effect.flip(
      Effect.gen(function* () {
        const pool = yield* McpClientPool.McpClientPool;
        return yield* pool.listTools(server);
      }).pipe(
        Effect.provide(
          McpClientPool.layerWith({ authProvider: () => authProvider(undefined, redirects) }),
        ),
      ),
    );
    expect(signedOut).toMatchObject({ _tag: "McpServerNeedsAuthError", server: "remote" });
    expect(redirects).toEqual(["/authorize"]);
  }),
);
