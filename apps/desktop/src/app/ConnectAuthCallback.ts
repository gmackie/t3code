// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Native loopback helper uses a bounded Node listener with AbortController cleanup.
import * as Schema from "effect/Schema";
import * as NodeHttp from "node:http";
import {
  oidcLoopbackAuthorizationRequest,
  oidcLoopbackCallbackUrl,
} from "@t3tools/shared/oidcAuth";

export class ConnectAuthCallbackError extends Schema.TaggedError<ConnectAuthCallbackError>()(
  "ConnectAuthCallbackError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

let active: AbortController | null = null;
// Settles once the previous sign-in's listener has released the fixed port.
let released: Promise<void> = Promise.resolve();

const RECEIVED_PAGE =
  '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>T3 Code</title><style>body{font-family:system-ui;display:grid;place-items:center;min-height:90vh;margin:0}main{max-width:360px;padding:32px}h1{font-size:24px}p{line-height:1.6;opacity:.7}</style></head><body><main><h1>Return to T3 Code</h1><p>You are signed in to gmackonnect. T3 Code is finishing the connection. You can close this tab.</p></main></body></html>';

/**
 * Opens a gmackonnect authorize URL in the browser and waits for the relay to forward the
 * code to the loopback target in its state. Returns the callback URL; the renderer runs
 * the PKCE exchange. A new sign-in replaces one still waiting.
 */
export async function receiveConnectAuthCallback(
  authorizationUrl: string,
  openBrowser: (url: string) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<string> {
  const request = oidcLoopbackAuthorizationRequest(authorizationUrl);
  active?.abort();
  const abort = new AbortController();
  active = abort;
  const previous = released;
  const done = Promise.withResolvers<void>();
  released = done.promise;
  await previous;
  const interrupted = () => abort.abort();
  signal?.addEventListener("abort", interrupted, { once: true });
  const callback = Promise.withResolvers<string>();
  // Keep early open/bind failures from leaving an unobserved rejection behind.
  void callback.promise.catch(() => undefined);
  const server = NodeHttp.createServer((incoming, response) => {
    response.setHeader("cache-control", "no-store");
    response.setHeader("referrer-policy", "no-referrer");
    response.setHeader("x-content-type-options", "nosniff");
    try {
      if (incoming.method !== "GET") throw new Error("method");
      const url = oidcLoopbackCallbackUrl(incoming.url ?? "/", request.returnTo, request.state);
      response.setHeader(
        "content-security-policy",
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      );
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(RECEIVED_PAGE);
      callback.resolve(url);
    } catch {
      response.writeHead(400).end("This response does not belong to the active sign-in.");
    }
  });
  const cancelled = () => callback.reject(new Error("Sign-in cancelled on this computer."));
  abort.signal.addEventListener("abort", cancelled, { once: true });
  const timer = setTimeout(
    () => callback.reject(new Error("Sign-in expired. Try again.")),
    300_000,
  );
  timer.unref();
  try {
    if (abort.signal.aborted) throw new Error("Sign-in cancelled on this computer.");
    await new Promise<void>((resolve, reject) => {
      server.once("error", () =>
        reject(
          new Error(
            "The gmackonnect sign-in port is in use on this computer. Close the other sign-in and try again.",
          ),
        ),
      );
      server.listen(Number(new URL(request.returnTo).port), "127.0.0.1", resolve);
    });
    if (abort.signal.aborted) throw new Error("Sign-in cancelled on this computer.");
    const opened = await Promise.race([openBrowser(request.authorizationUrl), callback.promise]);
    if (!opened) throw new Error("Could not open your sign-in browser.");
    return await callback.promise;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", interrupted);
    abort.signal.removeEventListener("abort", cancelled);
    if (active === abort) active = null;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    done.resolve();
  }
}
