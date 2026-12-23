/**
 * Off unless the settings below are bound. Records hold only a fixed list of fields, never the
 * request's URL, headers, body or an error's message: those carry tokens, ids and user data.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";

import { RelayApi } from "@t3tools/contracts/relay";

import { relayRoutedSegments } from "./hooks/HookForwarder.ts";

const SERVICE = "gmacko-relay";
const EXPORT_TIMEOUT = "3 seconds";
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

interface Destination {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface GmackoTelemetrySettings {
  readonly traces: Destination | undefined;
  readonly errors: Destination | undefined;
  readonly version: string | undefined;
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const httpsUrl = (value: unknown) => {
  const url = URL.parse(text(value));
  return url?.protocol === "https:" ? url : null;
};

/** A missing or malformed setting turns that destination off. */
export function gmackoTelemetrySettings(
  env: Readonly<Record<string, unknown>>,
): GmackoTelemetrySettings | null {
  const tracesUrl = httpsUrl(env.RELAY_DATAFLARE_TRACES_URL);
  const key = text(env.RELAY_DATAFLARE_KEY);
  const dsn = httpsUrl(env.RELAY_KVWN_DSN);
  const project = /^\/(\d+)$/u.exec(dsn?.pathname ?? "")?.[1];
  const metadata = env.CF_VERSION_METADATA;
  const version =
    typeof metadata === "object" && metadata !== null ? text(Reflect.get(metadata, "id")) : "";
  const traces =
    tracesUrl && key
      ? {
          url: tracesUrl.href,
          headers: { authorization: `Bearer ${key}`, "x-dataflare-project": SERVICE },
        }
      : undefined;
  const errors =
    dsn && project && /^[\w-]+$/u.test(dsn.username)
      ? {
          url: `https://${dsn.host}/api/${project}/envelope/`,
          headers: {
            "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${dsn.username}, sentry_client=${SERVICE}/1`,
          },
        }
      : undefined;
  return traces || errors
    ? { traces, errors, version: /^[\w-]{1,64}$/u.test(version) ? version : undefined }
    : null;
}

const templates = Object.values(RelayApi.groups)
  .flatMap((group) => Object.values(group.endpoints))
  .map((endpoint): ReadonlyArray<string> => String(endpoint.path).split("/").filter(Boolean))
  // Prefer `/v1/mobile/devices` over a parameter that happens to match it.
  .sort((a, b) => count(a) - count(b));

function count(segments: ReadonlyArray<string>) {
  return segments.filter((segment) => segment.startsWith(":")).length;
}

/** The declared route, such as `/v1/hooks/:endpointKey/:hookId/:token`. Never the real path. */
export function relayRouteTemplate(url: string): string {
  const segments = relayRoutedSegments(url);
  if (segments.length === 0) return "/";
  const match = templates.find(
    (template) =>
      template.length === segments.length &&
      template.every(
        (part, i) => part.startsWith(":") || part.toLowerCase() === segments[i]?.toLowerCase(),
      ),
  );
  return match ? `/${match.join("/")}` : "/other";
}

interface Failure {
  readonly type: string;
  readonly frames: ReadonlyArray<{
    readonly function: string;
    readonly filename: string;
    readonly lineno: number;
    readonly colno: number;
  }>;
}

const identifier = (value: unknown, fallback: string) =>
  typeof value === "string" && /^[A-Za-z_$][\w$.]{0,79}$/u.test(value) ? value : fallback;

/** An error's type and the positions in its stack. Its message can quote input, so it is left out. */
function failureOf(error: unknown): Failure {
  if (typeof error !== "object" || error === null) return { type: "UnknownError", frames: [] };
  const stack = error instanceof Error ? (error.stack ?? "") : "";
  const frames = [
    ...stack.matchAll(/^\s+at (?:(?:async )?(?:new )?(\S+) )?\(?\S*?:(\d+):(\d+)\)?$/gmu),
  ]
    .slice(0, 30)
    .map(([, name, line, column]) => ({
      function: identifier(name, "<anonymous>"),
      filename: "worker.js",
      lineno: Number(line),
      colno: Number(column),
    }))
    .toReversed();
  return {
    type: identifier(Reflect.get(error, "_tag") ?? Reflect.get(error, "name"), "UnknownError"),
    frames,
  };
}

/** The relay's own machine-readable reason, such as `persistence_failed`. */
function reasonOf(response: HttpServerResponse.HttpServerResponse): string | undefined {
  if (response.body._tag !== "Uint8Array" || response.body.body.length > 4096) return undefined;
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(response.body.body));
    if (typeof body !== "object" || body === null) return undefined;
    const reason: unknown = Reflect.get(body, "reason") ?? Reflect.get(body, "error");
    return typeof reason === "string" && /^[a-z_]{1,64}$/u.test(reason) ? reason : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A 500, a crash or our own deadline. Other 5xx answers report an offline host or an upstream
 * outage, which the relay expects; Dataflare still counts them.
 */
function unexpected(exit: Exit.Exit<HttpServerResponse.HttpServerResponse, unknown>) {
  if (Exit.isSuccess(exit)) {
    const { status } = exit.value;
    const reason = status >= 500 ? reasonOf(exit.value) : undefined;
    return {
      status,
      reason,
      failure:
        status === 500 || reason === "relay_request_deadline_exceeded"
          ? { type: "RelayInternalError", frames: [] }
          : undefined,
    };
  }
  if (Cause.hasInterruptsOnly(exit.cause))
    return { status: 499, reason: undefined, failure: undefined };
  return { status: 500, reason: undefined, failure: failureOf(Cause.squash(exit.cause)) };
}

const hex = (bytes: number) =>
  [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const post = ({ url, headers }: Destination, contentType: string, body: string) =>
  HttpClientRequest.post(url, { headers }).pipe(
    HttpClientRequest.bodyText(body, contentType),
    HttpClient.execute,
    Effect.timeout(EXPORT_TIMEOUT),
    // Telemetry is best effort: a slow or failing destination loses the record, nothing else.
    Effect.ignoreCause,
  );

const layerExport = Layer.mergeAll(
  FetchHttpClient.layer,
  // Workers support no redirect mode that fails; "manual" keeps the key from following one.
  Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" }),
  Layer.succeed(HttpClient.TracerDisabledWhen, () => true),
);

interface RequestRecord {
  readonly method: string;
  readonly url: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly version: string | undefined;
  readonly outcome: ReturnType<typeof unexpected>;
}

const attribute = (key: string, value: string) => ({ key, value: { stringValue: value } });

/** The bodies to export: an OTLP trace, and a Sentry envelope when the failure is unexpected. */
function exportBodies(record: RequestRecord) {
  const { startedAt, endedAt, version } = record;
  const { status, reason, failure } = record.outcome;
  const method = METHODS.has(record.method) ? record.method : "OTHER";
  const route = relayRouteTemplate(record.url);
  const name = `${method} ${route}`;
  const traceId = hex(16);
  const spanId = hex(8);
  const span = {
    traceId,
    spanId,
    name,
    kind: 2,
    startTimeUnixNano: `${startedAt}000000`,
    endTimeUnixNano: `${endedAt}000000`,
    attributes: [
      attribute("http.request.method", method),
      attribute("http.route", route),
      { key: "http.response.status_code", value: { intValue: status } },
      ...(reason ? [attribute("error.type", reason)] : []),
    ],
    status: { code: status >= 500 ? 2 : 0 },
  };
  const resource = [
    attribute("service.name", SERVICE),
    ...(version ? [attribute("service.version", version)] : []),
  ];
  const trace = JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: resource },
        scopeSpans: [{ scope: { name: SERVICE }, spans: [span] }],
      },
    ],
  });
  if (!failure) return { trace, error: undefined };

  const eventId = hex(16);
  const event = {
    event_id: eventId,
    timestamp: endedAt / 1000,
    platform: "javascript",
    level: "error",
    transaction: name,
    ...(version ? { release: `${SERVICE}@${version}` } : {}),
    tags: { route, method, status: String(status), ...(reason ? { reason } : {}) },
    contexts: { trace: { trace_id: traceId, span_id: spanId } },
    fingerprint: [failure.type, reason ?? "none", name],
    exception: {
      values: [
        {
          type: failure.type,
          value: reason ?? "Unexpected relay failure",
          ...(failure.frames.length > 0 ? { stacktrace: { frames: failure.frames } } : {}),
        },
      ],
    },
  };
  const error = [{ event_id: eventId }, { type: "event" }, event]
    .map((line) => JSON.stringify(line))
    .join("\n");
  return { trace, error };
}

/** Reports the request after it is answered, in the background. Changes neither answer nor error. */
export const withGmackoTelemetry =
  (settings: GmackoTelemetrySettings | null) =>
  <E, R>(httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) => {
    if (!settings) return httpEffect;
    const { traces, errors, version } = settings;
    const report = Effect.fnUntraced(
      function* (startedAt: number, exit: Exit.Exit<HttpServerResponse.HttpServerResponse, E>) {
        const { method, url } = yield* HttpServerRequest.HttpServerRequest;
        const endedAt = yield* Clock.currentTimeMillis;
        const outcome = unexpected(exit);
        const { trace, error } = exportBodies({
          method,
          url,
          startedAt,
          endedAt,
          version,
          outcome,
        });
        const context = yield* Cloudflare.Workers.WorkerExecutionContext;
        yield* context.waitUntil(
          Effect.all(
            [
              traces ? post(traces, "application/json", trace) : Effect.void,
              errors && error ? post(errors, "application/x-sentry-envelope", error) : Effect.void,
            ],
            { concurrency: 2, discard: true },
          ).pipe(Effect.provide(layerExport)),
        );
      },
      (effect) => Effect.ignoreCause(effect),
    );
    return Effect.flatMap(Clock.currentTimeMillis, (startedAt) =>
      Effect.onExit(httpEffect, (exit) => report(startedAt, exit)),
    );
  };
