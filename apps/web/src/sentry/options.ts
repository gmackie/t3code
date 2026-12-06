import type { BrowserOptions } from "@sentry/browser";
import { scrubSentryEvent } from "@t3tools/shared/sentry";

import { APP_VERSION } from "../branding";

/**
 * Errors only: breadcrumbs, request data, sessions, replay and tracing stay off, and every event
 * passes the shared scrubber before it leaves the client.
 */
export const clientOptions = {
  release: `t3code-web@${APP_VERSION}`,
  environment: import.meta.env.VITE_RELEASE_CHANNEL || "dev",
  defaultIntegrations: false,
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    urlQueryParams: false,
    stackFrameVariables: false,
    frameContextLines: 0,
  },
  maxBreadcrumbs: 0,
  beforeBreadcrumb: () => null,
  beforeSend: (event) => scrubSentryEvent(event),
} satisfies BrowserOptions;
