import * as Sentry from "@sentry/node";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isRelayTracingEnabled } from "@t3tools/shared/otelEnvironment";
import { scrubSentryEvent, scrubSentrySpan } from "@t3tools/shared/sentry";
import { makeSentryTracer } from "@t3tools/shared/sentryEffect";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Tracer from "effect/Tracer";

import packageJson from "../../package.json" with { type: "json" };
import { telemetryChannel } from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

declare const __T3CODE_BUILD_SENTRY_SERVER_DSN__: string | undefined;

// Only builds made with T3CODE_SENTRY_SERVER_DSN set carry a DSN, so upstream builds send nothing.
const BUILD_DSN =
  typeof __T3CODE_BUILD_SENTRY_SERVER_DSN__ === "undefined"
    ? ""
    : __T3CODE_BUILD_SENTRY_SERVER_DSN__;

const SentryConfig = Config.all({
  dsn: Config.String("T3CODE_SENTRY_SERVER_DSN").pipe(Config.withDefault(BUILD_DSN)),
  tracesSampleRate: Config.Number("T3CODE_SENTRY_TRACES_SAMPLE_RATE").pipe(Config.withDefault(0)),
});

/** Agent runs and MCP requests are always traced; other work follows the sample rate. */
export const isAlwaysTracedSpan = (name: string): boolean =>
  /^(?:invoke_agent|tools\/call|prompts\/get|resources\/read)(?: |$)/.test(name);

/**
 * The same opt-outs as product analytics and relay tracing. The desktop app delivers the login
 * shell's environment after the server starts, so nothing is sent until it has arrived.
 */
export const telemetryConsented = (environment: NodeJS.ProcessEnv): boolean =>
  environment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING !== "1" && isRelayTracingEnabled(environment);

const sentryOptions = (input: {
  readonly dsn: string;
  readonly tracesSampleRate: number;
  readonly consented: () => boolean;
}): Sentry.NodeOptions => ({
  dsn: input.dsn,
  release: `t3@${packageJson.version}`,
  environment: telemetryChannel,
  // Effect spans are the instrumentation; the SDK's module hooks and auto-instrumentation stay off.
  enableRuntimeChannelInjection: false,
  integrations: [
    Sentry.onUncaughtExceptionIntegration(),
    Sentry.linkedErrorsIntegration(),
    Sentry.dedupeIntegration(),
    Sentry.nodeContextIntegration(),
  ],
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
    graphQL: { document: false, variables: false },
    genAI: { inputs: false, outputs: false },
    mcp: { inputs: false, outputs: false },
    databaseQueryData: false,
    queues: false,
    stackFrameVariables: false,
    frameContextLines: 0,
  },
  maxBreadcrumbs: 0,
  beforeBreadcrumb: () => null,
  tracesSampler: ({ name, inheritOrSampleWith }) =>
    isAlwaysTracedSpan(name) ? 1 : inheritOrSampleWith(input.tracesSampleRate),
  beforeSend: (event) => scrubSentryEvent(event),
  beforeSendSpan: scrubSentrySpan,
  // Every envelope (errors, spans, client reports) passes here, so consent gates all of them.
  transport: (options) => {
    const transport = Sentry.makeNodeTransport(options);
    return {
      ...transport,
      send: (envelope) => (input.consented() ? transport.send(envelope) : Promise.resolve({})),
    };
  },
});

/**
 * Starts Sentry when a DSN is configured and telemetry is allowed, and returns the Effect tracer
 * that mirrors spans into it. `T3CODE_SENTRY_SERVER_DSN=` (empty) turns a built-in DSN off.
 */
export const start = Effect.fn("ServerSentry.start")(function* () {
  const config = yield* SentryConfig;
  const environment = yield* HostProcess.Environment;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const dsn = config.dsn.trim();
  if (
    dsn === "" ||
    !isRelayTracingEnabled(environment) ||
    ManagedPolicy.deniedBy(policy, "telemetry") !== undefined
  ) {
    return Option.none<Tracer.Tracer>();
  }
  const client = Sentry.initWithoutDefaultIntegrations(
    sentryOptions({
      dsn,
      tracesSampleRate: config.tracesSampleRate,
      consented: () => telemetryConsented(environment),
    }),
  );
  if (client === undefined) return Option.none<Tracer.Tracer>();
  yield* Effect.addFinalizer(() => Effect.promise(() => Sentry.close(2_000)));
  return Option.some(
    makeSentryTracer({
      traceRoot: (name) => config.tracesSampleRate > 0 || isAlwaysTracedSpan(name),
    }),
  );
});
