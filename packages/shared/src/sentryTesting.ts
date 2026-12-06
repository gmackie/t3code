import {
  createStackParser,
  createTransport,
  type ErrorEvent,
  resolvedSyncPromise,
  setCurrentClient,
  type StreamedSpanJSON,
} from "@sentry/core";
import { ServerRuntimeClient } from "@sentry/core/server";

/**
 * Installs a Sentry client that records the spans and errors it would send, and sends nothing.
 * The client is global, like a real one, so call this at the start of each test that needs it.
 */
export function initSentryTestClient() {
  const spans: Array<StreamedSpanJSON> = [];
  const errors: Array<ErrorEvent> = [];
  // Bound directly rather than through `init`, which warns when a test replaces the last client.
  const client = new ServerRuntimeClient({
    dsn: "https://public@sentry.invalid/1",
    integrations: [],
    tracesSampleRate: 1,
    stackParser: createStackParser(),
    transport: (options) => createTransport(options, () => resolvedSyncPromise({})),
    beforeSendSpan: (span) => {
      spans.push(span);
      return span;
    },
    beforeSend: (event) => {
      errors.push(event);
      return null;
    },
  });
  setCurrentClient(client);
  client.init();
  return { spans, errors };
}
