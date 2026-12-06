import { isElectron } from "../env";

/**
 * Reports client errors to Sentry. In the desktop app they go through the main process, which
 * applies the telemetry consent and exposes `__SENTRY_IPC__` only while its Sentry client runs.
 * Browser builds report only when built with `T3CODE_SENTRY_WEB_DSN`; without it the bundler
 * drops the Sentry chunk.
 */
export function startSentry(): void {
  if (isElectron) {
    if ("__SENTRY_IPC__" in window) void import("./renderer").then(({ start }) => start());
    return;
  }
  if (import.meta.env.VITE_SENTRY_WEB_DSN) {
    void import("./browser").then(({ start }) => start(import.meta.env.VITE_SENTRY_WEB_DSN));
  }
}
