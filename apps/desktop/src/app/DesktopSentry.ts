import * as Sentry from "@sentry/electron/main";
import { isRelayTracingEnabled } from "@t3tools/shared/otelEnvironment";
import { releaseChannelOf } from "@t3tools/shared/releaseResource";
import { scrubSentryEvent, scrubSentrySpan } from "@t3tools/shared/sentry";
import * as Electron from "electron";

import * as DesktopSentryState from "./DesktopSentryState.ts";

declare const __T3CODE_BUILD_SENTRY_DESKTOP_DSN__: string | undefined;

// Only builds made with T3CODE_SENTRY_DESKTOP_DSN set carry a DSN, so upstream builds send nothing.
const BUILD_DSN =
  typeof __T3CODE_BUILD_SENTRY_DESKTOP_DSN__ === "undefined"
    ? ""
    : __T3CODE_BUILD_SENTRY_DESKTOP_DSN__;

const tracesSampleRate = (): number => {
  const rate = Number(process.env.T3CODE_SENTRY_TRACES_SAMPLE_RATE ?? "0");
  return Number.isFinite(rate) ? Math.min(Math.max(rate, 0), 1) : 0;
};

/**
 * Starts Sentry when a DSN is configured; it sends nothing until `allowSendingWhen`. Call it before
 * the app is ready, when Sentry registers its renderer protocol. An empty
 * `T3CODE_SENTRY_DESKTOP_DSN` turns a built-in DSN off.
 */
export function init(): boolean {
  const dsn = (process.env.T3CODE_SENTRY_DESKTOP_DSN ?? BUILD_DSN).trim();
  if (dsn === "" || !isRelayTracingEnabled(process.env)) return false;
  const version = Electron.app.getVersion();
  Sentry.init({
    dsn,
    release: `t3code-desktop@${version}`,
    environment: Electron.app.isPackaged ? releaseChannelOf(version) : "dev",
    // Minidumps, screenshots, breadcrumbs, source lines and local variables can hold prompts,
    // code or file paths, so their integrations stay off.
    defaultIntegrations: [
      Sentry.electronContextIntegration(),
      Sentry.childProcessIntegration(),
      Sentry.onUncaughtExceptionIntegration(),
      Sentry.onUnhandledRejectionIntegration(),
      Sentry.preloadInjectionIntegration(),
      Sentry.linkedErrorsIntegration(),
      Sentry.dedupeIntegration(),
      Sentry.nodeContextIntegration({ cloudResource: false }),
      Sentry.normalizePathsIntegration(),
    ],
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      stackFrameVariables: false,
      frameContextLines: 0,
    },
    maxBreadcrumbs: 0,
    beforeBreadcrumb: () => null,
    tracesSampleRate: tracesSampleRate(),
    beforeSend: (event) => scrubSentryEvent(event),
    beforeSendSpan: scrubSentrySpan,
    // Renderer reports reach Sentry through this transport too, so one gate covers both.
    transport: (options) => {
      const transport = Sentry.makeElectronOfflineTransport()(options);
      return {
        ...transport,
        send: (envelope) =>
          DesktopSentryState.isSendingAllowed() ? transport.send(envelope) : Promise.resolve({}),
      };
    },
  });
  if (!Sentry.isInitialized()) return false;
  DesktopSentryState.markStarted(tracesSampleRate() > 0);
  return true;
}
