import * as Sentry from "@sentry/electron/renderer";

import { clientOptions } from "./options";

export function start(): void {
  Sentry.init({
    ...clientOptions,
    integrations: [
      Sentry.globalHandlersIntegration(),
      Sentry.linkedErrorsIntegration(),
      Sentry.dedupeIntegration(),
    ],
  });
}
