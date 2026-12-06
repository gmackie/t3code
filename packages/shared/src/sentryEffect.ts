import {
  captureException,
  continueTrace,
  isInitialized,
  type Span as SentrySpan,
  spanIsSampled,
  startInactiveSpan,
  startNewTrace,
  withActiveSpan,
} from "@sentry/core";
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as ErrorReporter from "effect/ErrorReporter";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";

import { causeErrorTag, delegateSpansOf } from "./observability.ts";

const SPAN_STATUS_OK = 1;
const SPAN_STATUS_ERROR = 2;

const nanosToSeconds = (nanos: bigint): number | undefined =>
  nanos === 0n ? undefined : Number(nanos / 1_000n) / 1_000_000;

/**
 * An Effect span mirrored to Sentry. Only the name, primitive attributes, timing and an
 * ok/error status are forwarded: span events carry log lines and exception text, so they stay
 * in the local trace file. The client's `beforeSendSpan` still decides which attributes leave.
 */
class SentryEffectSpan implements Tracer.Span {
  readonly _tag = "Span";
  readonly name: string;
  readonly spanId: string;
  readonly traceId: string;
  readonly parent: Option.Option<Tracer.AnySpan>;
  readonly annotations: Context.Context<never>;
  readonly links: ReadonlyArray<Tracer.SpanLink>;
  readonly sampled: boolean;
  readonly kind: Tracer.SpanKind;
  readonly attributes = new Map<string, unknown>();
  readonly sentry: SentrySpan;
  status: Tracer.SpanStatus;

  constructor(options: Parameters<Tracer.Tracer["span"]>[0], sentry: SentrySpan) {
    const context = sentry.spanContext();
    this.sentry = sentry;
    this.name = options.name;
    this.spanId = context.spanId;
    this.traceId = context.traceId;
    this.parent = options.parent;
    this.annotations = options.annotations;
    this.links = options.links;
    this.sampled = spanIsSampled(sentry);
    this.kind = options.kind;
    this.status = { _tag: "Started", startTime: options.startTime };
  }

  attribute(key: string, value: unknown): void {
    this.attributes.set(key, value);
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      this.sentry.setAttribute(key, value);
    }
  }

  event(): void {}

  addLinks(): void {}

  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    this.status = { _tag: "Ended", startTime: this.status.startTime, endTime, exit };
    if (Exit.isSuccess(exit)) {
      this.sentry.setStatus({ code: SPAN_STATUS_OK });
    } else if (Cause.hasInterruptsOnly(exit.cause)) {
      this.sentry.setStatus({ code: SPAN_STATUS_ERROR, message: "cancelled" });
    } else {
      this.sentry.setStatus({ code: SPAN_STATUS_ERROR, message: "internal_error" });
      this.sentry.setAttribute("error.type", causeErrorTag(exit.cause));
    }
    this.sentry.end(nanosToSeconds(endTime));
  }
}

const sentrySpanOf = (span: Tracer.AnySpan | undefined): SentrySpan | undefined => {
  if (span instanceof SentryEffectSpan) return span.sentry;
  const mirrored = delegateSpansOf(span).find((delegate) => delegate instanceof SentryEffectSpan);
  return mirrored instanceof SentryEffectSpan ? mirrored.sentry : undefined;
};

/**
 * Reports defects, not typed failures, to Sentry, linked to the span the failing fiber was in.
 * Typed failures are part of a service's contract and are handled by its caller.
 */
export const sentryDefectReporter: ErrorReporter.ErrorReporter = {
  [ErrorReporter.TypeId]: ErrorReporter.TypeId,
  report: ({ cause, fiber }) => {
    if (!isInitialized()) return;
    for (const reason of cause.reasons) {
      if (reason._tag !== "Die" || ErrorReporter.isIgnored(reason.defect)) continue;
      const capture = () =>
        captureException(reason.defect, {
          mechanism: { type: "auto.effect.defect", handled: false },
        });
      const span = sentrySpanOf(fiber.cache.span);
      if (span === undefined) capture();
      else withActiveSpan(span, capture);
    }
  },
};

/**
 * An Effect tracer that mirrors spans into the initialized Sentry client, for use as a
 * `makeLocalFileTracer` delegate. Spans Effect leaves unsampled (below the trace level) are not
 * created in Sentry; the rest go through the client's `tracesSampler` as roots. `traceRoot`
 * skips Sentry entirely for traces that cannot be sampled, which keeps untraced work cheap.
 */
export const makeSentryTracer = (
  options: { readonly traceRoot?: (name: string) => boolean } = {},
): Tracer.Tracer =>
  Tracer.make({
    span(spanOptions) {
      const parent = Option.getOrUndefined(spanOptions.parent);
      // Below an unsampled local span nothing reaches Sentry, so skip creating Sentry spans.
      const skipped =
        parent?._tag === "Span"
          ? !(parent instanceof SentryEffectSpan && parent.sampled)
          : options.traceRoot?.(spanOptions.name) === false;
      if (!spanOptions.sampled || skipped) return new Tracer.NativeSpan(spanOptions);
      const startTime = nanosToSeconds(spanOptions.startTime);
      const startOptions = {
        name: spanOptions.name,
        ...(startTime === undefined ? {} : { startTime }),
      };
      const sentry =
        parent instanceof SentryEffectSpan
          ? startInactiveSpan({ ...startOptions, parentSpan: parent.sentry })
          : parent === undefined
            ? startNewTrace(() =>
                startInactiveSpan({ ...startOptions, parentSpan: null, forceTransaction: true }),
              )
            : // A remote parent, such as a client's traceparent header.
              continueTrace(
                {
                  sentryTrace: `${parent.traceId}-${parent.spanId}-${parent.sampled ? 1 : 0}`,
                  baggage: undefined,
                },
                () => startInactiveSpan({ ...startOptions, forceTransaction: true }),
              );
      return new SentryEffectSpan(spanOptions, sentry);
    },
  });
