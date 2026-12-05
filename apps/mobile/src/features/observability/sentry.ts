import * as Sentry from "@sentry/react-native";
import * as Application from "expo-application";
import Constants from "expo-constants";

import { scrubSentryBreadcrumb, scrubSentryEvent } from "./sentry-privacy";

const configuredDsn: unknown = Constants.expoConfig?.extra?.sentry?.dsn;
const appVariant: unknown = Constants.expoConfig?.extra?.appVariant;
const dsn = typeof configuredDsn === "string" && configuredDsn !== "" ? configuredDsn : undefined;

export const sentryAvailable = dsn !== undefined;

let running = false;
let latestChange = 0;
let closing: Promise<void> = Promise.resolve();

// The native SDK sends the last session's native crash as it starts, so Sentry starts only
// once the crash report setting allows it, and closes when the setting turns off.
export function setSentryEnabled(enabled: boolean) {
  if (dsn === undefined || enabled === running) return Promise.resolve();
  running = enabled;
  const change = ++latestChange;
  if (!enabled) {
    closing = Sentry.close();
    return closing;
  }
  // close() stops the native SDK only after flushing, so a quick re-enable waits for it.
  return closing.then(() => {
    if (change === latestChange) startSentry(dsn);
  });
}

function startSentry(sentryDsn: string) {
  const { applicationId, nativeApplicationVersion, nativeBuildVersion } = Application;
  Sentry.init({
    dsn: sentryDsn,
    ...(typeof appVariant === "string" ? { environment: appVariant } : {}),
    // Matches the release and dist the build phases upload source maps and dSYMs under.
    ...(applicationId && nativeApplicationVersion && nativeBuildVersion
      ? {
          release: `${applicationId}@${nativeApplicationVersion}+${nativeBuildVersion}`,
          dist: nativeBuildVersion,
        }
      : {}),
    sendDefaultPii: false,
    attachScreenshot: false,
    attachViewHierarchy: false,
    // Replay stays out because its sample rates are unset; setting them, even to 0, adds it.
    enableCaptureFailedRequests: false,
    // Native iOS request breadcrumbs keep query strings and skip beforeBreadcrumb.
    enableNetworkBreadcrumbs: false,
    // observe.ts owns Hermes' single rejection tracker and forwards rejections here.
    integrations: [Sentry.reactNativeErrorHandlersIntegration({ onunhandledrejection: false })],
    beforeBreadcrumb: scrubSentryBreadcrumb,
    beforeSend: scrubSentryEvent,
  });
}

export function captureUnhandledRejection(rejection: unknown) {
  if (!running) return;
  Sentry.captureException(rejection, {
    mechanism: { type: "onunhandledrejection", handled: true },
  });
}

export function captureRenderError(error: unknown, componentStack: string | undefined) {
  if (!running) return;
  Sentry.captureException(error, {
    contexts: componentStack ? { react: { componentStack } } : {},
  });
}
