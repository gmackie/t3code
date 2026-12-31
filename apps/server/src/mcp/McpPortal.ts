import {
  type GmackoReleaseCallInput,
  GmackoReleaseInput,
  gmackoReleaseTools,
} from "@t3tools/contracts/gmackoRelease";
import { type RelayEnrollmentFailure } from "@t3tools/contracts/relayEnrollment";
import { type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import { GMACKO_SERVER } from "@t3tools/shared/gmackoPortal";
import { portalAdminTools } from "@t3tools/shared/gmackoPortalAdmin";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";

import * as GmackoPortalRelay from "./GmackoPortalRelay.ts";
import { ROUTE_NAME, routeTool } from "./GmackoRoute.ts";
import * as McpClientPool from "./McpClientPool.ts";
import * as McpClientInput from "./McpClientInput.ts";
import * as RelayCalls from "../relayEnrollment/RelayCalls.ts";
import type { McpThreadCaller, McpThreadInvocationScope } from "./McpInvocationContext.ts";
import type { SearchableTool } from "./McpToolExposure.ts";

export interface PortalAccess {
  readonly cwd: string;
  readonly projectId?: ProjectId;
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  readonly allowRelay?: boolean;
  readonly readOnly: boolean;
  readonly allowBatch: boolean;
  readonly requestSignIn?: (server: string) => Effect.Effect<void>;
}

interface Binding {
  readonly owner: McpThreadCaller;
  readonly refresh: Effect.Effect<boolean> | undefined;
  readonly access: Effect.Effect<PortalAccess | undefined>;
  readonly revoked: Deferred.Deferred<void>;
}

export class McpPortal extends Context.Service<
  McpPortal,
  {
    readonly bind: (
      owner: McpThreadCaller,
      access: Binding["access"],
      refresh?: Binding["refresh"],
    ) => Effect.Effect<void>;
    readonly refresh: (threadId: ThreadId) => Effect.Effect<boolean>;
    readonly revokeCredential: (credentialId: string) => Effect.Effect<void>;
    readonly forgetThread: (id: ThreadId) => Effect.Effect<void>;
    readonly discover: (
      scope: McpThreadInvocationScope,
      query?: string,
    ) => Effect.Effect<{
      readonly tools: ReadonlyArray<SearchableTool>;
      readonly unavailableServers: ReadonlyArray<string>;
    }>;
    readonly call: (
      scope: McpThreadInvocationScope,
      name: string,
      args: Record<string, unknown>,
      batch: boolean,
    ) => Effect.Effect<McpSchema.CallToolResult, McpSchema.InvalidParams>;
  }
>()("t3/mcp/McpPortal") {}

// Portal tools that run several cloud calls under one approval.
const portalCodeTools: ReadonlySet<string> = new Set(["gmacko.code_mode", "gmacko.execute"]);

const canList = (server: string, tool: McpClientPool.McpPoolTool, access: PortalAccess) => {
  if (server === GMACKO_SERVER && portalAdminTools.has(tool.name)) return false;
  const meta = tool._meta;
  const visibility =
    Predicate.isObject(meta) && Predicate.isObject(meta.ui) ? meta.ui.visibility : undefined;
  if (Array.isArray(visibility) && !visibility.includes("model")) return false;
  return (
    !access.readOnly ||
    (Predicate.isObject(tool.annotations) && tool.annotations.readOnlyHint === true)
  );
};

type Target =
  | ResolvedMcpServer
  | {
      readonly name: typeof GMACKO_SERVER;
      readonly relay: GmackoPortalRelay.GmackoPortalRelay["Service"];
    };

const fleetClient = (server: Target, permission: "fleet:read" | "fleet:manage") =>
  "transport" in server &&
  server.transport.type === "http" &&
  server.transport.url.startsWith("https://") &&
  server.transport.auth?.scopes.includes(permission);

const unavailable = () =>
  new McpSchema.InvalidParams({
    message:
      "This MCP tool is unavailable to the current thread. Search again or check Settings → Tools.",
  });
const RELAY_FAILURES: Partial<Record<RelayEnrollmentFailure | "pinned", string>> = {
  pinned:
    "T3 Code pins the runway tools itself: relay_release_plan, relay_release_status, relay_release_request and relay_release_reconcile. Use portal_call.",
  ownPortal:
    "Relay tools need this machine's own connection to the relay's Portal. The shared portal can't carry this machine's signature.",
  noSession: "This machine has no open relay session. A person starts one in Settings.",
  signInChanged:
    "Someone signed in to the Portal again, so this machine needs a new approval. A person does that in Settings.",
  runwayChanged:
    "Runway was connected again after this machine was approved, so it needs a new approval. A person does that in Settings.",
  callRefused:
    "The relay refused this call and didn't say why. The release may not exist. If someone connected Runway again, this machine needs Runway's new IDs and a new approval. A person does that in Settings. Do not repeat the call.",
  writesOff:
    "Relay writes are off on this machine, because another program could copy its key. Only relay_release_plan and relay_release_status work.",
  notAllowed: "This machine's relay access does not include that tool.",
  planFirst: "Read the plan with relay_release_plan on this machine first.",
  rollbackOff: "Rollback requests and relay_call_status are turned off in T3 Code.",
  alreadySent:
    "This write was already sent and its reply was lost. Its outcome is unknown. Do not send it again. Use relay_release_status.",
  alreadyRequested:
    "This release step was already requested or has moved on, so nothing was sent. Do not request it again. Use relay_release_status.",
  offline: "The Portal did not answer. Try the read again.",
  portalUnavailable: "The Portal could not confirm an answer. Try the read again.",
};
const relayFailure = (reason: RelayEnrollmentFailure | "pinned") =>
  new McpSchema.InvalidParams({
    message:
      RELAY_FAILURES[reason] ?? `This machine can't use the relay now (${reason}). Check Settings.`,
  });
const decodeCall = Schema.decodeUnknownEffect(GmackoReleaseInput, { onExcessProperty: "error" });

/** An agent's write waits for the person behind its thread, who sees every value first. */
const callRunway = Effect.fn("McpPortal.callRunway")(function* (
  relayCalls: RelayCalls.RelayCalls["Service"],
  args: Record<string, unknown>,
) {
  const call = yield* decodeCall(args).pipe(Effect.mapError(() => relayFailure("pinned")));
  const run = (input: GmackoReleaseCallInput) =>
    relayCalls.run(input).pipe(Effect.mapError(({ reason }) => relayFailure(reason)));
  if (gmackoReleaseTools[call.tool].effect === "read") return yield* run({ action: "read", call });
  const prepared = yield* run({ action: "prepare", call });
  if (prepared.kind !== "confirm") return yield* relayFailure("confirmAgain");
  const { id, tool, values, operationId, mergeSha, machineId, target, revision } =
    prepared.confirmation;
  const shown = [
    ...values.map(({ name, value }) => `${name}: ${value}`),
    ...(operationId === null ? [] : [`operation: ${operationId}`]),
    ...(mergeSha === null ? [] : [`merge SHA, as the Portal reported it: ${mergeSha}`]),
    `target: ${target}`,
    `machine: ${machineId}`,
    `policy revision: ${revision}`,
    ...(tool === "relay_rollback_request"
      ? [
          "T3 Code can't check which version these IDs name, and they could be false. The rollback itself is decided in Gmacko.",
        ]
      : []),
  ].join("\n");
  const answer = yield* McpClientInput.askApproval({
    key: "relay-write",
    personOnly: true,
    state: `relay ${tool} ${shown}`,
    message: `Send ${tool} to Runway?\n${shown}`,
  });
  if (answer !== "accepted") {
    return yield* new McpSchema.InvalidParams({
      message:
        answer === "unavailable"
          ? "T3 Code can't ask a person from here, so nothing was sent."
          : "The person did not approve this. Nothing was sent. Do not ask again unless they request it.",
    });
  }
  return yield* run({ action: "confirm", id });
});
const decodeResult = Schema.decodeUnknownEffect(McpSchema.CallToolResult);
const make = Effect.gen(function* () {
  const pool = yield* McpClientPool.McpClientPool;
  const relayCalls = Option.getOrUndefined(yield* Effect.serviceOption(RelayCalls.RelayCalls));
  const relay = Option.getOrUndefined(
    yield* Effect.serviceOption(GmackoPortalRelay.GmackoPortalRelay),
  );
  const allowsRelay = (access: PortalAccess) =>
    access.allowRelay && !access.servers.some((server) => server.name === GMACKO_SERVER);
  const targets = (access: PortalAccess): ReadonlyArray<Target> =>
    relay && allowsRelay(access)
      ? [...access.servers, { name: GMACKO_SERVER, relay }]
      : access.servers;
  const stillAllowed = (target: Target, access: PortalAccess) =>
    "relay" in target
      ? allowsRelay(access)
      : access.servers.some(
          (candidate) =>
            candidate.name === target.name &&
            JSON.stringify(candidate.transport) === JSON.stringify(target.transport),
        );
  const bindings = new Map<ThreadId, Binding>();
  const retire = Effect.fnUntraced(function* (binding: Binding) {
    if (bindings.get(binding.owner.threadId) === binding) bindings.delete(binding.owner.threadId);
    yield* Deferred.succeed(binding.revoked, undefined);
    yield* pool.closeSession(binding.owner.providerSessionId);
  });
  const current = Effect.fnUntraced(function* (scope: McpThreadInvocationScope) {
    const binding = bindings.get(scope.thread.threadId);
    if (
      !binding ||
      scope.client ||
      scope.toolAllowlist ||
      binding.owner.providerSessionId !== scope.thread.providerSessionId ||
      binding.owner.providerInstanceId !== scope.thread.providerInstanceId
    )
      return undefined;
    const access = yield* binding.access;
    if (!access || bindings.get(scope.thread.threadId) !== binding) return undefined;
    return {
      binding,
      access,
      session: {
        threadId: binding.owner.threadId,
        credentialId: binding.owner.providerSessionId,
        cwd: access.cwd,
        projectId: access.projectId,
      },
    };
  });
  const forgetThread = Effect.fn("McpPortal.forgetThread")(function* (id: ThreadId) {
    const binding = bindings.get(id);
    if (binding) yield* retire(binding);
  });
  // The listing and call share the exact target, including the relay's grant version.
  const list = Effect.fnUntraced(function* (
    server: Target,
    session: Parameters<typeof pool.listTools>[1],
  ) {
    if ("relay" in server) return yield* server.relay.list;
    const tools = yield* pool.listTools(server, session);
    return {
      tools,
      call: (name: string, args: Record<string, unknown>) =>
        pool.callTool(server, { name, arguments: args }, session),
    };
  });
  return McpPortal.of({
    bind: Effect.fn("McpPortal.bind")(function* (owner, access, refresh) {
      const previous = bindings.get(owner.threadId);
      const revoked = yield* Deferred.make<void>();
      bindings.set(owner.threadId, { owner, access, revoked, refresh });
      if (previous) {
        yield* Deferred.succeed(previous.revoked, undefined);
        if (previous.owner.providerSessionId !== owner.providerSessionId) {
          yield* pool.closeSession(previous.owner.providerSessionId);
        }
      }
    }),
    forgetThread,
    refresh: Effect.fn("McpPortal.refresh")(function* (threadId) {
      const binding = bindings.get(threadId);
      if (!binding?.refresh) return false;
      return yield* binding.refresh.pipe(
        Effect.raceFirst(Deferred.await(binding.revoked).pipe(Effect.as(false))),
      );
    }),
    revokeCredential: Effect.fn("McpPortal.revokeCredential")(function* (credentialId) {
      for (const binding of bindings.values()) {
        if (binding.owner.providerSessionId === credentialId) yield* retire(binding);
      }
    }),
    discover: Effect.fn("McpPortal.discover")(function* (scope, query = "") {
      const source = yield* current(scope);
      const empty = { tools: [], unavailableServers: [] };
      if (!source) return empty;
      const { binding, access, session } = source;
      const prefix = /^([a-z][a-z0-9_-]*)\.\S+$/i.exec(query.trim())?.[1]?.toLowerCase();
      const all = targets(access);
      const servers = prefix ? all.filter((server) => server.name === prefix) : all;
      if (servers.length === 0) return empty;
      const catalogs = new Map<string, ReadonlyArray<McpClientPool.McpPoolTool>>();
      const needsAuth = new Set<string>();
      // One deadline for all servers. Keep fast results even if another server never answers.
      yield* Effect.forEach(
        servers,
        (server) =>
          list(server, session).pipe(
            Effect.match({
              onSuccess: (catalog) => {
                catalogs.set(server.name, catalog?.tools ?? []);
              },
              onFailure: (error) => {
                if (error._tag === "McpServerNeedsAuthError") needsAuth.add(server.name);
              },
            }),
          ),
        { concurrency: 4, discard: true },
      ).pipe(Effect.timeoutOption("5 seconds"), Effect.raceFirst(Deferred.await(binding.revoked)));
      const live = yield* current(scope);
      if (
        !live ||
        live.binding !== binding ||
        live.session.cwd !== session.cwd ||
        live.session.projectId !== session.projectId
      )
        return empty;
      const tools: SearchableTool[] = [];
      const unavailableServers: string[] = [];
      for (const server of servers) {
        if (!stillAllowed(server, live.access)) continue;
        const catalog = catalogs.get(server.name);
        if (catalog === undefined) {
          if (
            needsAuth.has(server.name) &&
            live.access.requestSignIn &&
            (prefix === server.name || query.trim().toLowerCase() === server.name)
          ) {
            yield* live.access.requestSignIn(server.name);
          }
          if (unavailableServers.length < 10)
            unavailableServers.push(
              needsAuth.has(server.name) ? server.name + " (sign in required)" : server.name,
            );
          continue;
        }
        for (const tool of catalog) {
          const name = server.name + "." + tool.name;
          if (!canList(server.name, tool, live.access)) continue;
          if (name === ROUTE_NAME) {
            if (fleetClient(server, "fleet:read")) {
              tools.push(routeTool(!live.access.readOnly && !!fleetClient(server, "fleet:manage")));
            }
          } else if (!portalCodeTools.has(name) || live.access.allowBatch)
            tools.push({
              name,
              description: tool.description ?? "",
              inputSchema: tool.inputSchema,
            });
        }
      }
      return { tools, unavailableServers };
    }),
    call: Effect.fn("McpPortal.call")(function* (scope, name, args, batch) {
      const index = name.indexOf(".");
      const source = yield* current(scope);
      if (index <= 0 || !source) return yield* unavailable();
      const { binding, session, access } = source;
      const server = targets(access).find((entry) => entry.name === name.slice(0, index));
      if (!server || (name === ROUTE_NAME && (!fleetClient(server, "fleet:read") || batch)))
        return yield* unavailable();
      const toolName = name.slice(index + 1);
      const dispatch = Effect.gen(function* () {
        const catalog = yield* list(server, session);
        if (!catalog) return yield* unavailable();
        const tool = catalog.tools.find((candidate) => candidate.name === toolName);
        // A server can change its catalog while the call is waiting. Recheck the live
        // thread and the exact target after discovery, including per-call mode limits.
        const live = yield* current(scope);
        if (
          !live ||
          live.binding !== binding ||
          live.session.cwd !== session.cwd ||
          live.session.projectId !== session.projectId ||
          !tool ||
          !canList(server.name, tool, live.access) ||
          !stillAllowed(server, live.access)
        ) {
          return yield* unavailable();
        }
        // A server's readOnlyHint cannot replace per-operation approval.
        if (
          name === ROUTE_NAME &&
          args.operation !== "read" &&
          (live.access.readOnly || !fleetClient(server, "fleet:manage"))
        ) {
          return yield* unavailable();
        }
        if ((batch || portalCodeTools.has(name)) && !live.access.allowBatch) {
          return yield* new McpSchema.InvalidParams({
            message: "Use tool_call for this operation so the provider can request approval.",
          });
        }
        if (server.name === GMACKO_SERVER && args.connection === "runway") {
          // Only a signed call may reach Runway, and T3 signs only its own pinned tools.
          if (!relayCalls || batch || live.access.readOnly) return yield* unavailable();
          if (name !== "gmacko.portal_call") return yield* relayFailure("pinned");
          if ("relay" in server) return yield* relayFailure("ownPortal");
          const reply = yield* callRunway(relayCalls, args);
          return yield* decodeResult({
            content: [],
            isError: reply.kind === "unknown",
            structuredContent: reply,
          }).pipe(Effect.mapError(unavailable));
        }
        const result = yield* catalog.call(toolName, args);
        if (!result) {
          return yield* new McpSchema.InvalidParams({
            message: "T3 could not confirm the portal result. Check for changes before retrying.",
          });
        }
        return yield* decodeResult(result).pipe(
          Effect.mapError((cause) =>
            Object.defineProperty(
              new McpSchema.InvalidParams({
                message: "The MCP server returned an invalid tool result.",
              }),
              "cause",
              { value: cause },
            ),
          ),
        );
      });
      return yield* dispatch.pipe(
        Effect.tapErrorTag("McpServerNeedsAuthError", () =>
          Effect.gen(function* () {
            const latest = yield* current(scope);
            if (
              latest?.binding === binding &&
              latest.access.requestSignIn &&
              latest.access.servers.some((target) => target.name === server.name)
            ) {
              yield* latest.access.requestSignIn(server.name);
            }
          }),
        ),
        Effect.catchTags({
          McpClientPoolError: (error) =>
            Effect.fail(new McpSchema.InvalidParams({ message: error.message })),
          McpServerNeedsAuthError: (error) =>
            Effect.fail(new McpSchema.InvalidParams({ message: error.message })),
        }),
        Effect.raceFirst(
          Deferred.await(binding.revoked).pipe(Effect.andThen(() => Effect.fail(unavailable()))),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(McpPortal, make);
