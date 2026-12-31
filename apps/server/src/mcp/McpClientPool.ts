// oxlint-disable effecttsgo/node-builtin-import -- Connection keys use Node's synchronous digest.
import * as NodeCrypto from "node:crypto";

import { mcpServerVariableRecord, type ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import { type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ServerSettings } from "@t3tools/contracts/settings";
import {
  GMACKO_SERVER,
  approvedGmackoServer,
  isGmackoMachineServer,
} from "@t3tools/shared/gmackoPortal";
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
import * as Stream from "effect/Stream";

import * as PortScanner from "../preview/PortScanner.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as McpRemoteAuth from "./McpRemoteAuth.ts";
import { configuredMcpServer } from "./mcpEnvironmentReferences.ts";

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

interface SessionScope {
  readonly threadId?: ThreadId;
  readonly projectId?: ProjectId | undefined;
  readonly credentialId: string;
  readonly cwd: string;
}

export interface McpPoolTool {
  readonly name: string;
  readonly description?: string | undefined;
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
 * Connections to Settings → Tools servers. Provider sessions never share a
 * connection with each other or a plugin panel. Changing the server's resolved
 * settings selects a new connection, and unused ones close after the idle window.
 */
export class McpClientPool extends Context.Service<
  McpClientPool,
  {
    /** A notification invalidates only sessions using that exact server configuration. */
    readonly toolsRevision: (server: ResolvedMcpServer) => number;
    readonly listTools: (
      server: ResolvedMcpServer,
      session?: SessionScope,
    ) => Effect.Effect<ReadonlyArray<McpPoolTool>, McpClientPoolFailure>;
    readonly callTool: (
      server: ResolvedMcpServer,
      input: { readonly name: string; readonly arguments: Record<string, unknown> },
      session?: SessionScope,
    ) => Effect.Effect<McpPoolCallToolResult, McpClientPoolFailure>;
    readonly readResource: (
      server: ResolvedMcpServer,
      uri: string,
    ) => Effect.Effect<{ readonly contents: ReadonlyArray<unknown> }, McpClientPoolFailure>;
    /** Closes every connection to the named server, e.g. when its plugin is disabled. */
    readonly closeServer: (name: string) => Effect.Effect<void>;
    readonly closeSession: (credentialId: string) => Effect.Effect<void>;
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
  readonly portalKey: string | undefined;
  readonly projectId: ProjectId | undefined;
  readonly credentialId: string | undefined;
  readonly client: Deferred.Deferred<Client, McpClientPoolFailure>;
  connected: Client | undefined;
  readonly inFlight: Set<AbortController>;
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
const connectionKey = (server: ResolvedMcpServer, session?: SessionScope): string =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        server,
        session?.credentialId,
        session?.cwd,
        session?.threadId,
        session?.projectId,
      ]),
    )
    .digest("hex");

const allowed = (
  settings: ServerSettings | undefined,
  name: string,
  key: string | undefined,
  projectId: ProjectId | undefined,
) => {
  if (!settings?.gmackoPortalOnly) return true;
  if (key === undefined) return false;
  const server = approvedGmackoServer(settings, name, projectId);
  return server !== undefined && connectionKey({ name, transport: server.transport }) === key;
};

// The SDK restarts its retry budget on every successful SSE response, even
// when a stateless server immediately closes it. After one retry, signal
// that this connection doesn't offer a standalone stream (MCP's 405).
const makeStreamFetch = (fetchFn: FetchLike, machineOnly: boolean): FetchLike => {
  let emptyCloses = 0;
  return async (url, options) => {
    const init = machineOnly ? { ...options, redirect: "error" as const } : options;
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

const MAX_TOOL_PAGES = 100;

async function listAllTools(client: Client, signal: AbortSignal) {
  const tools: McpPoolTool[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  while (seen.size < MAX_TOOL_PAGES) {
    const page = await client.listTools(cursor === undefined ? undefined : { cursor }, { signal });
    for (const tool of page.tools) tools.push(tool);
    cursor = page.nextCursor;
    if (cursor === undefined) return tools;
    if (seen.has(cursor)) throw new Error("MCP tool list repeated a cursor.");
    seen.add(cursor);
  }
  throw new Error("MCP tool list exceeded the page limit.");
}

const transportFor = (
  sdk: Sdk,
  server: ResolvedMcpServer,
  options: McpClientPoolOptions,
  machineOnly: boolean,
  session?: SessionScope,
) => {
  const { transport } = server;
  if (transport.type === "stdio") {
    return new sdk.StdioClientTransport({
      command: transport.command,
      args: [...transport.args],
      ...(session ? { cwd: session.cwd } : {}),
      // Inherit the server's environment as provider CLIs do, so the pool's copy and
      // the session copies agree on HOME and XDG_STATE_HOME and can share state.
      env: {
        ...inheritedEnvironment(),
        ...mcpServerVariableRecord(transport.env),
        ...(session?.threadId === undefined
          ? {}
          : { [PortScanner.AGENT_THREAD_ENV]: session.threadId }),
      },
      // Server stderr can echo secrets from its environment, so it isn't forwarded.
      stderr: "ignore",
    });
  }
  const authProvider = options.authProvider?.(server);
  return new sdk.StreamableHTTPClientTransport(new URL(transport.url), {
    fetch: makeStreamFetch(fetch, machineOnly),
    requestInit: { headers: mcpServerVariableRecord(transport.headers) },
    ...(authProvider ? { authProvider } : {}),
  });
};

const make = Effect.fn("McpClientPool.make")(function* (options: McpClientPoolOptions = {}) {
  const settings = yield* Effect.serviceOption(ServerSettingsService);
  const remoteAuth = yield* Effect.serviceOption(McpRemoteAuth.McpRemoteAuth);
  const idleTimeout = Duration.fromInputUnsafe(options.idleTimeout ?? DEFAULT_IDLE_TIMEOUT);
  const entries = new Map<string, Entry>();
  let portalPolicy: ServerSettings | undefined;
  const paused = (name: string) =>
    new McpClientPoolError({
      server: name,
      operation: "connect",
      cause: "Paused in portal-only mode.",
    });
  const revisions = new Map<string, number>();
  let revision = 0;
  const lock = yield* Semaphore.make(1);
  const fibers = yield* Scope.make("sequential");

  const closeClient = (client: Client) =>
    Effect.promise(() => client.close()).pipe(Effect.ignoreCause({ log: true }));

  const drop = Effect.fnUntraced(function* (key: string, entry: Entry) {
    if (entries.get(key) !== entry) return;
    entries.delete(key);
    for (const request of entry.inFlight) request.abort();
    if (entry.idle) yield* Fiber.interrupt(entry.idle);
    if (entry.connected) yield* closeClient(entry.connected);
  });

  const connect = (
    server: ResolvedMcpServer,
    key: string,
    entry: Entry,
    catalogKey: string,
    session?: SessionScope,
  ) =>
    Effect.tryPromise({
      try: async (signal) => {
        const loaded = await getSdk();
        signal.throwIfAborted();
        if (entries.get(key) !== entry) throw new Error("MCP connection was closed.");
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
        // Track the client before initialization so revocation can also close a pending handshake.
        entry.connected = client;
        const machineOnly = entry.portalKey !== undefined && server.name !== GMACKO_SERVER;
        // The SDK's transport classes predate exactOptionalPropertyTypes.
        await client.connect(
          transportFor(loaded, server, options, machineOnly, session) as Transport,
          {
            signal,
          },
        );
        return client;
      },
      catch: (cause) => failureFor(server, "connect", cause),
    }).pipe(
      Effect.tap((client) =>
        Effect.sync(() => {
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
    session?: SessionScope,
    portalKey?: string,
  ) {
    const key = connectionKey(server, session);
    // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Session revocation cancels active SDK requests independently of their calling fibers.
    const request = new AbortController();
    const entry = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        if (!allowed(portalPolicy, server.name, portalKey, session?.projectId))
          return yield* paused(server.name);
        let current = entries.get(key);
        if (!current) {
          current = {
            name: server.name,
            portalKey,
            projectId: session?.projectId,
            credentialId: session?.credentialId,
            client: yield* Deferred.make<Client, McpClientPoolFailure>(),
            connected: undefined,
            inFlight: new Set(),
            idle: undefined,
          };
          entries.set(key, current);
          const catalogKey = connectionKey(configuredMcpServer(catalog));
          yield* connect(server, key, current, catalogKey, session).pipe(Effect.forkIn(fibers));
        }
        current.inFlight.add(request);
        if (current.idle) {
          yield* Fiber.interrupt(current.idle);
          current.idle = undefined;
        }
        return current;
      }),
    );
    return { key, entry, request };
  });

  const release = (key: string, entry: Entry, request: AbortController) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        entry.inFlight.delete(request);
        if (entry.inFlight.size > 0 || entries.get(key) !== entry) return;
        if (!(yield* Deferred.isDone(entry.client))) return yield* drop(key, entry);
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
    use: (client: Client, signal: AbortSignal) => Promise<A>,
    session?: SessionScope,
    portalKey?: string,
    catalog = server,
  ): Effect.Effect<A, McpClientPoolFailure> =>
    Effect.acquireUseRelease(
      acquire(server, catalog, session, portalKey),
      ({ key, entry, request }) =>
        Deferred.await(entry.client).pipe(
          Effect.flatMap((client) =>
            Effect.tryPromise({
              try: (signal) => use(client, AbortSignal.any([request.signal, signal])),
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
      ({ key, entry, request }) => release(key, entry, request),
    );

  const withClient = Effect.fnUntraced(function* <A>(
    server: ResolvedMcpServer,
    operation: McpClientPoolError["operation"],
    use: (client: Client, signal: AbortSignal) => Promise<A>,
    session?: SessionScope,
  ) {
    const { name, transport } = server;
    // Match the configured transport before adding a bearer token, and recheck after OAuth.
    const portalKey =
      name === GMACKO_SERVER
        ? connectionKey({ name, transport })
        : session &&
            portalPolicy &&
            (isGmackoMachineServer(name, { enabled: true, transport }) ||
              (session.threadId && session.projectId && transport.type === "http"))
          ? connectionKey(configuredMcpServer(server))
          : undefined;
    if (!allowed(portalPolicy, name, portalKey, session?.projectId)) return yield* paused(name);
    // Settings can change before the subscriber gets a chance to retire the old connections.
    if (Option.isSome(settings)) {
      const current = yield* settings.value.getSettings.pipe(Effect.mapError(() => paused(name)));
      if (!allowed(current, name, portalKey, session?.projectId)) return yield* paused(name);
    }
    if (
      transport.type !== "http" ||
      transport.auth === undefined ||
      options.authProvider !== undefined
    ) {
      return yield* withResolvedClient(server, operation, use, session, portalKey);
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
        session,
        portalKey,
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

  const closeWhere = (matches: (entry: Entry) => boolean) =>
    lock.withPermits(1)(
      Effect.suspend(() =>
        Effect.forEach(
          [...entries].filter(([, entry]) => matches(entry)),
          ([key, entry]) => drop(key, entry),
          { discard: true },
        ),
      ),
    );

  if (Option.isSome(settings)) {
    const changes = yield* settings.value.subscribeChanges;
    const applyPolicy = Effect.fn("McpClientPool.applyPolicy")(function* (current: ServerSettings) {
      portalPolicy = current.gmackoPortalOnly ? current : undefined;
      if (portalPolicy) {
        yield* closeWhere(
          (entry) => !allowed(current, entry.name, entry.portalKey, entry.projectId),
        );
      }
    });
    yield* applyPolicy(yield* settings.value.getSettings.pipe(Effect.orDie));
    yield* Stream.runForEach(changes, applyPolicy).pipe(Effect.forkScoped);
  }

  return McpClientPool.of({
    toolsRevision: (server) =>
      revisions.size === 0 ? 0 : (revisions.get(connectionKey(server)) ?? 0),
    listTools: Effect.fn("McpClientPool.listTools")(function* (server, session) {
      return yield* withClient(server, "listTools", listAllTools, session);
    }),
    callTool: Effect.fn("McpClientPool.callTool")(function* (server, input, session) {
      const result = yield* withClient(
        server,
        "callTool",
        (client, signal) =>
          client.callTool({ name: input.name, arguments: input.arguments }, undefined, { signal }),
        session,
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
      const result = yield* withClient(server, "readResource", (client, signal) =>
        client.readResource({ uri }, { signal }),
      );
      return { contents: result.contents };
    }),
    closeServer: Effect.fn("McpClientPool.closeServer")(function* (name) {
      yield* closeWhere((entry) => entry.name === name);
    }),
    closeSession: Effect.fn("McpClientPool.closeSession")(function* (credentialId) {
      yield* closeWhere((entry) => entry.credentialId === credentialId);
    }),
  });
});

export const layerWith = (options: McpClientPoolOptions) =>
  Layer.effect(McpClientPool, make(options));

export const layer = layerWith({});
