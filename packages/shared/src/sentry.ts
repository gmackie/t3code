import type { Event, Exception, StackFrame, StreamedSpanJSON } from "@sentry/core";

import { truncate } from "./String.ts";

/**
 * Span attributes the T3 Sentry plugin (gmackie/t3code-sentry-plugin) queries
 * to find a thread's traces. Renaming one breaks the plugin's thread panel.
 */
export const SENTRY_THREAD_ID_ATTRIBUTE = "t3_thread_id";
export const SENTRY_RUN_ID_ATTRIBUTE = "t3_run_id";

/**
 * String attributes that may leave the machine. Everything else is dropped unless it is a number
 * or a boolean, so a new span attribute stays local until someone decides it is safe to send.
 */
const SENDABLE_STRING_ATTRIBUTES = new Set([
  SENTRY_THREAD_ID_ATTRIBUTE,
  SENTRY_RUN_ID_ATTRIBUTE,
  "t3.run.outcome",
  "error.type",
  "gen_ai.operation.name",
  "gen_ai.agent.name",
  "gen_ai.provider.name",
  "gen_ai.request.model",
  "gen_ai.response.model",
  "gen_ai.conversation.id",
  "gen_ai.tool.name",
  "mcp.method.name",
  "mcp.tool.name",
  "mcp.prompt.name",
  "mcp.transport",
  "mcp.session.id",
  "network.transport",
  "network.protocol.version",
  "otel.kind",
  "http.request.method",
  "http.method",
  "http.route",
  "rpc.system",
  "rpc.service",
  "rpc.method",
  "db.system",
  "db.system.name",
  "db.operation.name",
]);

const SENDABLE_TAGS = new Set([SENTRY_THREAD_ID_ATTRIBUTE, SENTRY_RUN_ID_ATTRIBUTE, "surface"]);
const SENDABLE_CONTEXTS = new Set(["os", "runtime", "app", "device", "browser", "trace"]);
const MAX_TEXT_LENGTH = 1_000;

const REDACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(bearer|basic|token)(\s+|=|:\s*)[\w.~+/=-]{8,}/gi, "$1$2[redacted]"],
  [/\b(?:sk|pk|rk)-[\w-]{16,}/g, "[redacted]"],
  [/\b(?:gh[opsur]_|github_pat_|glpat-|xox[abprs]-|AKIA|ASIA)[\w-]{10,}/g, "[redacted]"],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, "[redacted]"],
  // URLs keep their scheme and host; paths and queries carry repo names, files and tokens.
  [/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/?#@'"`<>]*@)?([^\s/?#'"`<>]+)[^\s'"`<>)\]]*/gi, "$1$2"],
  [/[\w.%+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/gi, "[email]"],
  [/(?<![\w.:/-])~?\/(?:[^\s/'"`:;,()[\]{}<>]+\/)+[^\s/'"`:;,()[\]{}<>]*/g, "[path]"],
  [/(?:\b[a-z]:|\\\\[^\s\\]+)\\(?:[^\s\\'"`:;,()<>]+\\)*[^\s\\'"`:;,()<>]*/gi, "[path]"],
  [/\b([A-Z][A-Z0-9_]{2,})=[^\s'"`]+/g, "$1=[redacted]"],
  [/\b[\w+/]{40,}={0,2}/g, "[redacted]"],
];

/** Removes credentials, URLs paths, file paths, emails and env values, then caps the length. */
export function redactSentryText(text: string): string {
  let redacted = text;
  for (const [pattern, replacement] of REDACTIONS) {
    redacted = redacted.replace(pattern, replacement);
  }
  return truncate(redacted, MAX_TEXT_LENGTH);
}

/** Keeps only the package-relative part of a stack frame path, never the install location. */
export function redactFramePath(path: string): string {
  const [withoutQuery = path] = path.split(/[?#]/, 1);
  if (/^(?:node:|app:\/\/|internal\/|<)/.test(withoutQuery)) return withoutQuery;
  const url = /^[a-z][a-z0-9+.-]*:\/\/[^/]+(\/.*)$/i.exec(withoutQuery);
  if (url?.[1]) return url[1];
  const normalized = withoutQuery.replaceAll("\\", "/");
  const nodeModules = normalized.lastIndexOf("/node_modules/");
  if (nodeModules !== -1) return normalized.slice(nodeModules + 1);
  const app = /\/((?:apps|packages)\/.*|app\.asar\/.*|dist(?:-electron)?\/.*)$/.exec(normalized);
  if (app?.[1]) return app[1];
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

type AttributeRecord = Readonly<Record<string, unknown>>;

const sendableValue = (key: string, value: unknown): unknown => {
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") {
    return SENDABLE_STRING_ATTRIBUTES.has(key) || key.startsWith("sentry.")
      ? redactSentryText(value)
      : undefined;
  }
  // Streamed spans may wrap a value with its unit.
  if (typeof value === "object" && value !== null && "value" in value) {
    const inner = sendableValue(key, value.value);
    return inner === undefined ? undefined : { ...value, value: inner };
  }
  return undefined;
};

function scrubAttributes<A extends AttributeRecord>(attributes: A): A {
  const sendable: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attributes)) {
    const kept = sendableValue(key, value);
    if (kept !== undefined) sendable[key] = kept;
  }
  return sendable as A;
}

function scrubFrame(frame: StackFrame): StackFrame {
  return {
    ...(frame.filename === undefined ? {} : { filename: redactFramePath(frame.filename) }),
    ...(frame.abs_path === undefined ? {} : { abs_path: redactFramePath(frame.abs_path) }),
    ...(frame.module === undefined ? {} : { module: redactFramePath(frame.module) }),
    ...(frame.function === undefined ? {} : { function: frame.function }),
    ...(frame.lineno === undefined ? {} : { lineno: frame.lineno }),
    ...(frame.colno === undefined ? {} : { colno: frame.colno }),
    ...(frame.in_app === undefined ? {} : { in_app: frame.in_app }),
    ...(frame.platform === undefined ? {} : { platform: frame.platform }),
    ...(frame.instruction_addr === undefined ? {} : { instruction_addr: frame.instruction_addr }),
  };
}

function scrubException(exception: Exception): Exception {
  return {
    ...(exception.type === undefined ? {} : { type: exception.type }),
    ...(exception.value === undefined ? {} : { value: redactSentryText(exception.value) }),
    ...(exception.mechanism === undefined
      ? {}
      : {
          mechanism: {
            type: exception.mechanism.type,
            ...(exception.mechanism.handled === undefined
              ? {}
              : { handled: exception.mechanism.handled }),
            ...(exception.mechanism.synthetic === undefined
              ? {}
              : { synthetic: exception.mechanism.synthetic }),
            ...(exception.mechanism.exception_id === undefined
              ? {}
              : { exception_id: exception.mechanism.exception_id }),
            ...(exception.mechanism.parent_id === undefined
              ? {}
              : { parent_id: exception.mechanism.parent_id }),
            ...(exception.mechanism.source === undefined
              ? {}
              : { source: exception.mechanism.source }),
          },
        }),
    ...(exception.stacktrace?.frames === undefined
      ? {}
      : { stacktrace: { frames: exception.stacktrace.frames.map(scrubFrame) } }),
  };
}

/** Returns a span that carries only sendable attributes and a redacted name. */
export function scrubSentrySpan(span: StreamedSpanJSON): StreamedSpanJSON {
  return {
    ...span,
    name: redactSentryText(span.name),
    attributes: scrubAttributes(span.attributes),
    ...(span.links === undefined
      ? {}
      : { links: span.links.map(({ attributes: _attributes, ...link }) => link) }),
  };
}

/**
 * Error events keep their exception types, redacted messages, package-relative
 * stack frames, runtime context and allowlisted tags. Request data, users, host names,
 * breadcrumbs, extras and local variables never leave the machine.
 */
export function scrubSentryEvent<E extends Event>(event: E): E {
  const {
    request: _request,
    user: _user,
    server_name: _serverName,
    breadcrumbs: _breadcrumbs,
    extra: _extra,
    modules: _modules,
    tags,
    contexts,
    exception,
    message,
    logentry,
    transaction,
    ...rest
  } = event;
  const sendableTags =
    tags === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(tags).flatMap(([key, value]) =>
            SENDABLE_TAGS.has(key) && value !== undefined
              ? [[key, typeof value === "string" ? redactSentryText(value) : value]]
              : [],
          ),
        );
  const sendableContexts =
    contexts === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(contexts).flatMap(([key, context]) => {
            if (!SENDABLE_CONTEXTS.has(key) || context === undefined) return [];
            if (key !== "trace") return [[key, context]];
            const { data, ...trace } = context as { data?: AttributeRecord };
            return [[key, data === undefined ? trace : { ...trace, data: scrubAttributes(data) }]];
          }),
        );
  return {
    ...rest,
    ...(sendableTags === undefined ? {} : { tags: sendableTags }),
    ...(sendableContexts === undefined ? {} : { contexts: sendableContexts }),
    ...(exception?.values === undefined
      ? {}
      : { exception: { values: exception.values.map(scrubException) } }),
    ...(message === undefined ? {} : { message: redactSentryText(message) }),
    ...(logentry?.message === undefined
      ? {}
      : { logentry: { message: redactSentryText(logentry.message) } }),
    ...(transaction === undefined ? {} : { transaction: redactSentryText(transaction) }),
  } as E;
}
