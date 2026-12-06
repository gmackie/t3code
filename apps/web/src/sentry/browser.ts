import * as Sentry from "@sentry/browser";

import { clientOptions } from "./options";

export function start(dsn: string): void {
  Sentry.init({
    ...clientOptions,
    dsn,
    integrations: [
      Sentry.globalHandlersIntegration(),
      Sentry.linkedErrorsIntegration(),
      Sentry.dedupeIntegration(),
    ],
  });
}
