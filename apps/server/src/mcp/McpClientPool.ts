// oxlint-disable effecttsgo/node-builtin-import -- Connection keys use Node's synchronous digest.
import * as NodeCrypto from "node:crypto";

import { mcpServerVariableRecord, type ResolvedMcpServer } from "@t3tools/contracts";
import { MCP_APP_EXTENSION_ID, MCP_APP_MIME_TYPE } from "@t3tools/shared/mcpApp";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as McpRemoteAuth from "./McpRemoteAuth.ts";

export class McpClientPoolError extends Schema.TaggedError<McpClientPoolError>()(
  "McpClientPoolError",
  {
    server: Schema.String,
    operation: Schema.Literals(["connect", "listTools", "callTool", "readResource"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `MCP server "${this.server}" failed during ${this.operation}.`;
  }
}

/** The server wants a sign-in T3 doesn't have yet; panels show "Sign in" instead of failing. */
export class McpServerNeedsAuthError extends Schema.TaggedError<McpServerNeedsAuthError>()(
  "McpServerNeedsAuthError",
  {
    server: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `MCP server "${this.server}" needs you to sign in.`;
  }
}

export const isMcpServerNeedsAuthError = Schema.is(McpServerNeedsAuthError);

export type McpClientPoolFailure = McpClientPoolError | McpServerNeedsAuthError;

// The SDK costs ~95 ms to import, so it loads on the first connection, not at server start.
const loadSdk = () =>
  Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/auth.js"),
    import("@modelcontextprotocol/sdk/client/stdio.js"),
    import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
  ]).then(([client, auth, stdio, http]) => ({ ...client, ...auth, ...stdio, ...http }));
type Sdk = Awaited<ReturnType<typeof loadSdk>>;
let sdk: Promise<Sdk> | undefined;
let loadedSdk: Sdk | undefined;
const getSdk = () =>
  (sdk ??= loadSdk().then((loaded) => {
    loadedSdk = loaded;
    return loaded;
  }));

// Auth failures come from an open or opening connection, so the SDK is loaded by then.
const isAuthFailure = (cause: unknown) =>
  loadedSdk !== undefined &&
  (cause instanceof loadedSdk.UnauthorizedError ||
    (cause instanceof loadedSdk.StreamableHTTPError && cause.code === 401));

export interface McpPoolTool {
  readonly name: string;
  readonly inputSchema: unknown;
  readonly _meta?: unknown;
  readonly annotations?: unknown;
}

export interface McpPoolCallToolResult {
  readonly content: ReadonlyArray<unknown>;
  readonly structuredContent?: unknown;
  readonly isError?: boolean;
  readonly _meta?: unknown;
}

/**
 * T3's own connections to Settings → Tools servers, for work that has no
 * provider session, such as rendering a plugin panel. Callers pass a server
 * resolved from settings with secrets materialized; any change to its config
 * selects a new connection, and unused ones close after the idle window.
 */
export class McpClientPool extends Context.Service<
  McpClientPool,
  {
    /** A notification invalidates only sessions using that exact server configuration. */
    readonly toolsRevision: (server: ResolvedMcpServer) => number;
    readonly listTools: (
      server: ResolvedMcpServer,
    ) => Effect.Effect<ReadonlyArray<McpPoolTool>, McpClientPoolFailure>;
    readonly callTool: (
      server: ResolvedMcpServer,
      input: { readonly name: string; readonly arguments: Record<string, unknown> },
    ) => Effect.Effect<McpPoolCallToolResult, McpClientPoolFailure>;
    readonly readResource: (
      server: ResolvedMcpServer,
      uri: string,
    ) => Effect.Effect<{ readonly contents: ReadonlyArray<unknown> }, McpClientPoolFailure>;
    /** Closes every connection to the named server, e.g. when its plugin is disabled. */
    readonly closeServer: (name: string) => Effect.Effect<void>;
  }
>()("t3/mcp/McpClientPool") {}

export interface McpClientPoolOptions {
  readonly idleTimeout?: Duration.Input;
  /** Signs requests to http servers; the SDK runs refresh and reports a missing sign-in. */
  readonly authProvider?: (server: ResolvedMcpServer) => OAuthClientProvider | undefined;
}

const DEFAULT_IDLE_TIMEOUT = Duration.minutes(5);
const CLIENT_INFO = { name: "t3-code", version: "1.0.0" } as const;

interface Entry {
  readonly name: string;
  readonly client: Deferred.Deferred<Client, McpClientPoolFailure>;
  connected: Client | undefined;
  inFlight: number;
  idle: Fiber.Fiber<void> | undefined;
}

const inheritedEnvironment = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );

const failureFor = (
  server: ResolvedMcpServer,
  operation: McpClientPoolError["operation"],
  cause: unknown,
): McpClientPoolFailure =>
  isAuthFailure(cause)
    ? new McpServerNeedsAuthError({ server: server.name, cause })
    : new McpClientPoolError({ server: server.name, operation, cause });

// The key covers secrets, so it is hashed and never logged.
const connectionKey = (server: ResolvedMcpServer): string =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(server)).digest("hex");

// The SDK restarts its retry budget on every successful SSE response, even
// when a stateless server immediately closes it. After one retry, signal
// that this connection doesn't offer a standalone stream (MCP's 405).
const makeStreamFetch = (fetchFn: FetchLike): FetchLike => {
  let emptyCloses = 0;
  return async (url, init) => {
    if (init?.method !== "GET") return fetchFn(url, init);
    const headers = new Headers(init.headers);
    if (
      headers.get("accept") !== "text/event-stream" ||
      headers.has("mcp-session-id") ||
      headers.has("last-event-id")
    ) {
      return fetchFn(url, init);
    }
    if (emptyCloses >= 2) return new Response(null, { status: 405 });

    const previous = emptyCloses;
    emptyCloses = 0;
    const started = performance.now();
    const response = await fetchFn(url, init);
    if (
      response.status !== 200 ||
      !response.body ||
      response.headers.has("mcp-session-id") ||
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
        "text/event-stream"
    ) {
      return response;
    }
    let empty = true;
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (chunk.byteLength > 0) empty = false;
          controller.enqueue(chunk);
        },
        flush() {
          if (empty && performance.now() - started < 1_000) emptyCloses = previous + 1;
        },
      }),
    );
    return new Response(body, response);
  };
};

const transportFor = (sdk: Sdk, server: ResolvedMcpServer, options: McpClientPoolOptions) => {
  const { transport } = server;
  if (transport.type === "stdio") {
    return new sdk.StdioClientTransport({
      command: transport.command,
      args: [...transport.args],
      // Inherit the server's environment as provider CLIs do, so the pool's copy and
      // the session copies agree on HOME and XDG_STATE_HOME and can share state.
      env: {
        ...inheritedEnvironment(),
        ...mcpServerVariableRecord(transport.env),
      },
      // Server stderr can echo secrets from its environment, so it isn't forwarded.
      stderr: "ignore",
    });
  }
  const authProvider = options.authProvider?.(server);
  return new sdk.StreamableHTTPClientTransport(new URL(transport.url), {
    fetch: makeStreamFetch(fetch),
    requestInit: { headers: mcpServerVariableRecord(transport.headers) },
    ...(authProvider ? { authProvider } : {}),
  });
};

const make = Effect.fn("McpClientPool.make")(function* (options: McpClientPoolOptions = {}) {
  const remoteAuth = yield* Effect.serviceOption(McpRemoteAuth.McpRemoteAuth);
  const idleTimeout = Duration.fromInputUnsafe(options.idleTimeout ?? DEFAULT_IDLE_TIMEOUT);
  const entries = new Map<string, Entry>();
  const revisions = new Map<string, number>();
  let revision = 0;
  const lock = yield* Semaphore.make(1);
  const fibers = yield* Scope.make("sequential");

  const closeClient = (client: Client) =>
    Effect.promise(() => client.close()).pipe(Effect.ignoreCause({ log: true }));

  const drop = Effect.fnUntraced(function* (key: string, entry: Entry) {
    if (entries.get(key) !== entry) return;
    entries.delete(key);
    if (entry.idle) yield* Fiber.interrupt(entry.idle);
    if (entry.connected) yield* closeClient(entry.connected);
  });

  const connect = (server: ResolvedMcpServer, key: string, entry: Entry, catalogKey: string) =>
    Effect.tryPromise({
      try: async () => {
        const loaded = await getSdk();
        const client = new loaded.Client(CLIENT_INFO, {
          listChanged: {
            tools: {
              autoRefresh: false,
              debounceMs: 0,
              onChanged: () => {
                if (entries.get(key) !== entry) return;
                // Keep invalidations across idle disconnects without retaining old configurations.
                revisions.delete(catalogKey);
                revisions.set(catalogKey, ++revision);
                if (revisions.size > 512) revisions.delete(revisions.keys().next().value!);
              },
            },
          },
          capabilities: {
            extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } },
          },
        });
        // The SDK's transport classes predate exactOptionalPropertyTypes.
        await client.connect(transportFor(loaded, server, options) as Transport);
        return client;
      },
      catch: (cause) => failureFor(server, "connect", cause),
    }).pipe(
      Effect.tap((client) =>
        Effect.sync(() => {
          entry.connected = client;
          // A crashed process or dropped session reconnects on the next request.
          client.onclose = () => {
            if (entries.get(key) === entry) entries.delete(key);
          };
        }),
      ),
      Effect.exit,
      Effect.flatMap((exit) =>
        Deferred.done(entry.client, exit).pipe(
          // Waiters see the failure; the next request starts a fresh connection.
          Effect.andThen(
            Exit.isFailure(exit) ? lock.withPermits(1)(drop(key, entry)) : Effect.void,
          ),
        ),
      ),
    );

  const acquire = Effect.fnUntraced(function* (
    server: ResolvedMcpServer,
    catalog: ResolvedMcpServer,
  ) {
    const key = connectionKey(server);
    const entry = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        let current = entries.get(key);
        if (!current) {
          current = {
            name: server.name,
            client: yield* Deferred.make<Client, McpClientPoolFailure>(),
            connected: undefined,
            inFlight: 0,
            idle: undefined,
          };
          entries.set(key, current);
          yield* connect(
            server,
            key,
            current,
            catalog === server ? key : connectionKey(catalog),
          ).pipe(Effect.forkIn(fibers));
        }
        current.inFlight += 1;
        if (current.idle) {
          yield* Fiber.interrupt(current.idle);
          current.idle = undefined;
        }
        return current;
      }),
    );
    return { key, entry };
  });

  const release = (key: string, entry: Entry) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        entry.inFlight -= 1;
        if (entry.inFlight > 0 || entries.get(key) !== entry) return;
        entry.idle = yield* Effect.sleep(idleTimeout).pipe(
          Effect.andThen(
            lock.withPermits(1)(
              Effect.suspend(() => {
                // Clear first so drop doesn't interrupt this fiber.
                entry.idle = undefined;
                return drop(key, entry);
              }),
            ),
          ),
          Effect.forkIn(fibers),
        );
      }),
    );

  const withResolvedClient = <A>(
    server: ResolvedMcpServer,
    operation: McpClientPoolError["operation"],
    use: (client: Client) => Promise<A>,
    catalog = server,
  ): Effect.Effect<A, McpClientPoolFailure> =>
    Effect.acquireUseRelease(
      acquire(server, catalog),
      ({ key, entry }) =>
        Deferred.await(entry.client).pipe(
          Effect.flatMap((client) =>
            Effect.tryPromise({
              try: () => use(client),
              catch: (cause) => failureFor(server, operation, cause),
            }).pipe(
              // A revoked sign-in drops the connection so the next request starts clean.
              Effect.tapError((error) =>
                error._tag === "McpServerNeedsAuthError"
                  ? lock.withPermits(1)(drop(key, entry))
                  : Effect.void,
              ),
            ),
          ),
        ),
      ({ key, entry }) => release(key, entry),
    );

  const withClient = Effect.fnUntraced(function* <A>(
    server: ResolvedMcpServer,
    operation: McpClientPoolError["operation"],
    use: (client: Client) => Promise<A>,
  ) {
    const { name, transport } = server;
    if (
      transport.type !== "http" ||
      transport.auth === undefined ||
      options.authProvider !== undefined
    ) {
      return yield* withResolvedClient(server, operation, use);
    }
    if (Option.isNone(remoteAuth)) {
      return yield* new McpServerNeedsAuthError({
        server: name,
        cause: "OAuth is unavailable here.",
      });
    }
    const auth = remoteAuth.value;
    const target = { name, transport: { ...transport, auth: transport.auth } };
    const authFailure = (cause: Effect.Error<ReturnType<typeof auth.accessToken>>) =>
      cause._tag === "McpTokenRefreshUnavailable"
        ? new McpClientPoolError({ server: name, operation, cause })
        : new McpServerNeedsAuthError({ server: name, cause });
    const send = (token: McpRemoteAuth.McpOAuthCredential) =>
      withResolvedClient(
        {
          name,
          transport: {
            ...transport,
            headers: [
              ...transport.headers.filter(
                (header) => header.name.toLowerCase() !== "authorization",
              ),
              { name: "Authorization", value: `Bearer ${token.accessToken}`, sensitive: true },
            ],
          },
        },
        operation,
        use,
        server,
      );
    const token = yield* auth.accessToken(target).pipe(Effect.mapError(authFailure));
    return yield* send(token).pipe(
      Effect.catchTags({
        McpServerNeedsAuthError: () =>
          auth.refresh(target, token).pipe(Effect.mapError(authFailure), Effect.flatMap(send)),
      }),
    );
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* Scope.close(fibers, Exit.void);
      const clients = [...entries.values()].flatMap((entry) => entry.connected ?? []);
      entries.clear();
      yield* Effect.forEach(clients, closeClient, { concurrency: "unbounded", discard: true });
    }),
  );

  return McpClientPool.of({
    toolsRevision: (server) =>
      revisions.size === 0 ? 0 : (revisions.get(connectionKey(server)) ?? 0),
    listTools: Effect.fn("McpClientPool.listTools")(function* (server) {
      const result = yield* withClient(server, "listTools", (client) => client.listTools());
      return result.tools;
    }),
    callTool: Effect.fn("McpClientPool.callTool")(function* (server, input) {
      const result = yield* withClient(server, "callTool", (client) =>
        client.callTool({ name: input.name, arguments: input.arguments }),
      );
      return {
        content: Array.isArray(result.content) ? result.content : [],
        ...(result.structuredContent === undefined
          ? {}
          : { structuredContent: result.structuredContent }),
        ...(result.isError === true ? { isError: true } : {}),
        ...(result._meta === undefined ? {} : { _meta: result._meta }),
      };
    }),
    readResource: Effect.fn("McpClientPool.readResource")(function* (server, uri) {
      const result = yield* withClient(server, "readResource", (client) =>
        client.readResource({ uri }),
      );
      return { contents: result.contents };
    }),
    closeServer: Effect.fn("McpClientPool.closeServer")(function* (name) {
      yield* lock.withPermits(1)(
        Effect.forEach(
          [...entries].filter(([, entry]) => entry.name === name),
          ([key, entry]) => drop(key, entry),
          { discard: true },
        ),
      );
    }),
  });
});

export const layerWith = (options: McpClientPoolOptions) =>
  Layer.effect(McpClientPool, make(options));

export const layer = layerWith({});
