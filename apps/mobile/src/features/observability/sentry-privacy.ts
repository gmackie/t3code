import type { Breadcrumb, ErrorEvent } from "@sentry/react-native";
import { redactSentryText } from "@t3tools/shared/sentry";

const HTTP_BREADCRUMB_CATEGORIES = new Set(["fetch", "xhr", "http"]);
const URL_DATA_KEYS = new Set(["url", "from", "to"]);

// redactSentryText cuts absolute URLs to scheme and host; relative paths still lose their query.
function redactUrl(url: string): string {
  const [withoutQuery = ""] = url.split(/[?#]/, 1);
  return redactSentryText(withoutQuery);
}

// Keeps scalars only: objects and arrays can hold arguments, bodies or headers.
function scrubData(data: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const scrubbed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === "string") {
      scrubbed[key] = URL_DATA_KEYS.has(key) ? redactUrl(value) : redactSentryText(value);
    } else if (typeof value === "number" || typeof value === "boolean") {
      scrubbed[key] = value;
    }
  }
  return scrubbed;
}

function scrubHttpData(data: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { method, status_code, url } = data;
  return {
    ...(typeof method === "string" ? { method } : {}),
    ...(typeof status_code === "number" ? { status_code } : {}),
    ...(typeof url === "string" ? { url: redactUrl(url) } : {}),
  };
}

export function scrubSentryBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  if (breadcrumb.category === "console") return null;
  const isHttp =
    breadcrumb.type === "http" || HTTP_BREADCRUMB_CATEGORIES.has(breadcrumb.category ?? "");
  return {
    ...breadcrumb,
    ...(breadcrumb.message === undefined ? {} : { message: redactSentryText(breadcrumb.message) }),
    ...(breadcrumb.data === undefined
      ? {}
      : { data: isHttp ? scrubHttpData(breadcrumb.data) : scrubData(breadcrumb.data) }),
  };
}

export function scrubSentryEvent(event: ErrorEvent): ErrorEvent {
  if (event.message !== undefined) event.message = redactSentryText(event.message);
  if (event.logentry) {
    event.logentry =
      event.logentry.message === undefined
        ? {}
        : { message: redactSentryText(event.logentry.message) };
  }
  for (const exception of event.exception?.values ?? []) {
    if (exception.value !== undefined) exception.value = redactSentryText(exception.value);
  }
  if (event.request) {
    event.request = event.request.url === undefined ? {} : { url: redactUrl(event.request.url) };
  }
  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs.flatMap((breadcrumb) => {
      const scrubbed = scrubSentryBreadcrumb(breadcrumb);
      return scrubbed ? [scrubbed] : [];
    });
  }
  // The install ID is the only user field reports keep; the device name is often a person's name.
  if (event.user?.id === undefined) delete event.user;
  else event.user = { id: event.user.id };
  delete event.server_name;
  if (event.contexts?.device) delete event.contexts.device.name;
  delete event.extra;
  return event;
}
