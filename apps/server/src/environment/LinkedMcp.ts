import { AuthSessionId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { type ServerSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";

import * as SessionStore from "../auth/SessionStore.ts";
import * as McpClientPool from "../mcp/McpClientPool.ts";
import type { McpClientCaller } from "../mcp/McpInvocationContext.ts";
import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "../mcp/mcpEnvironmentReferences.ts";
import { resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import * as Settings from "../serverSettings.ts";

export const Input = Schema.Struct({
  action: Schema.Literals(["identify", "list", "call"]),
  server: Schema.optionalKey(McpServerName),
  tool: Schema.optionalKey(TrimmedNonEmptyString),
  arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

export const Result = Schema.Struct({
  sessionId: Schema.optionalKey(Schema.String),
  server: Schema.optionalKey(Schema.String),
  tools: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        description: Schema.String,
        inputSchema: Schema.Unknown,
      }),
    ),
  ),
  result: Schema.optionalKey(
    Schema.Struct({
      content: Schema.Array(Schema.Unknown),
      structuredContent: Schema.optionalKey(Schema.Unknown),
      isError: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});

export class LinkedMcp extends Context.Service<
  LinkedMcp,
  {
    readonly use: <R>(
      input: typeof Input.Type,
      client: McpClientCaller | undefined,
      check: Effect.Effect<unknown, OrchestratorMcpFailure, R>,
    ) => Effect.Effect<typeof Result.Type, OrchestratorMcpFailure, R>;
  }
>()("t3/environment/LinkedMcp") {}

const decodeGrants = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Array(TrimmedNonEmptyString))),
  ),
);
const encodePayload = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeResult = Schema.decodeUnknownOption(McpSchema.CallToolResult);
const denied = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "This tool is unavailable to this link. Check the destination's server and grant.",
  });
const unavailable = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "The linked MCP server could not complete the request.",
  });

function modelVisible(tool: McpClientPool.McpPoolTool) {
  const meta = tool._meta;
  const visibility =
    Predicate.isObject(meta) && Predicate.isObject(meta.ui) ? meta.ui.visibility : undefined;
  return !Array.isArray(visibility) || visibility.includes("model");
}

export const make = Effect.fn("LinkedMcp.make")(function* (
  settings: Pick<Settings.ServerSettingsService["Service"], "getSettings" | "subscribeChanges">,
  sessions: Pick<SessionStore.SessionStore["Service"], "awaitInvalidation">,
  pool: Pick<McpClientPool.McpClientPool["Service"], "listTools" | "callTool" | "closeSession">,
) {
  const env = yield* HostProcess.Environment;
  const cwd = yield* HostProcess.WorkingDirectory;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let nextSession = 0;

  const granted = Effect.fn("LinkedMcp.granted")(function* (
    file: string,
    sessionId: string,
    server: string,
  ) {
    const grants = decodeGrants(yield* fs.readFileString(file).pipe(Effect.mapError(denied)));
    if (Option.isNone(grants) || !Object.hasOwn(grants.value, sessionId)) return yield* denied();
    const link = grants.value[sessionId]!;
    const tools = Object.hasOwn(link, server) ? link[server] : undefined;
    if (!tools?.length) return yield* denied();
    return new Set(tools);
  });

  const use: LinkedMcp["Service"]["use"] = Effect.fn("LinkedMcp.use")(function* <R>(
    input: typeof Input.Type,
    client: McpClientCaller | undefined,
    check: Effect.Effect<unknown, OrchestratorMcpFailure, R>,
  ) {
    if (!client?.linked || !client.senderThread || client.access !== "full-access")
      return yield* denied();
    const { sessionId } = client;
    const { action, server, tool } = input;
    if (action === "identify" && !server && !tool && !input.arguments) return { sessionId };
    if (!server || action === "identify" || (action === "list" ? tool || input.arguments : !tool)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "Use identify alone, list with server, or call with server, tool and optional arguments.",
      });
    }
    const file = env.T3CODE_MCP_LINK_GRANTS_FILE;
    if (!file || !path.isAbsolute(file)) return yield* denied();
    const allow = yield* granted(file, sessionId, server);
    if (tool && !allow.has(tool)) return yield* denied();
    const selected = (current: ServerSettings) =>
      resolveAgentTools(current, null).servers.find(
        (entry) => entry.name === server && entry.transport.type === "stdio",
      );
    const snapshot = settings.getSettings.pipe(Effect.mapError(denied), Effect.map(selected));
    const original = yield* snapshot;
    if (!original) return yield* denied();
    const resolved = expandEnvironmentReferences([original], (name) => env[name]).servers[0];
    if (resolved?.transport.type !== "stdio") return yield* denied();
    const protectedValues = [
      ...resolved.transport.env.filter((entry) => entry.sensitive).map((entry) => entry.value),
      ...environmentReferenceNames([original]).map((name) => env[name]),
    ]
      .filter((secret): secret is string => !!secret)
      .map((secret) => JSON.stringify(secret).slice(1, -1));
    const authorized = Effect.gen(function* () {
      yield* check;
      const current = yield* granted(file, sessionId, server);
      if ((tool && !current.has(tool)) || !Equal.equals(yield* snapshot, original))
        return yield* denied();
      return current;
    });
    // A one-request connection prevents sharing cwd, state or a live process across callers.
    const session = { credentialId: "linked-mcp:" + ++nextSession, cwd };
    const dispatch = Effect.gen(function* () {
      yield* authorized;
      const listed = yield* pool.listTools(resolved, session).pipe(Effect.mapError(unavailable));
      const current = yield* authorized;
      const tools = listed.filter(
        (entry) => allow.has(entry.name) && current.has(entry.name) && modelVisible(entry),
      );
      if (action === "list") {
        return {
          server,
          tools: tools.map(({ name, description, inputSchema }) => ({
            name,
            description: description ?? "",
            inputSchema,
          })),
        };
      }
      if (!tool || !tools.some((entry) => entry.name === tool)) return yield* denied();
      const response = yield* pool
        .callTool(resolved, { name: tool, arguments: input.arguments ?? {} }, session)
        .pipe(Effect.mapError(unavailable));
      yield* authorized;
      const result = decodeResult(response);
      if (Option.isNone(result)) return yield* unavailable();
      const { content, structuredContent, isError } = result.value;
      return {
        server,
        result: {
          content,
          ...(structuredContent === undefined ? {} : { structuredContent }),
          ...(isError === undefined ? {} : { isError }),
        },
      };
    });
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const changes = yield* settings.subscribeChanges;
        const disabled = changes.pipe(
          Stream.filter((value) => !Equal.equals(selected(value), original)),
          Stream.runHead,
          Effect.andThen(() => Effect.fail(denied())),
        );
        const revoked = sessions.awaitInvalidation(AuthSessionId.make(sessionId)).pipe(
          Effect.mapError(denied),
          Effect.andThen(() => Effect.fail(denied())),
        );
        const directory = path.dirname(file);
        const grantEdited = fs.watch(directory).pipe(
          Stream.filter((event) => path.resolve(directory, event.path) === path.resolve(file)),
          Stream.runHead,
          Effect.mapError(denied),
          Effect.andThen(() => Effect.fail(denied())),
        );
        const payload = yield* dispatch.pipe(
          Effect.raceFirst(grantEdited),
          Effect.raceFirst(disabled),
          Effect.raceFirst(revoked),
          Effect.ensuring(pool.closeSession(session.credentialId)),
        );
        const encoded = yield* encodePayload(payload).pipe(Effect.mapError(unavailable));
        if (protectedValues.some((value) => encoded.includes(value))) return yield* denied();
        if (Buffer.byteLength(encoded) > 256 * 1024) return yield* unavailable();
        return payload;
      }),
    );
  });
  return LinkedMcp.of({ use });
});

export const layer = Layer.effect(
  LinkedMcp,
  Effect.gen(function* () {
    return yield* make(
      yield* Settings.ServerSettingsService,
      yield* SessionStore.SessionStore,
      yield* McpClientPool.McpClientPool,
    );
  }),
);
