import { RelayPortalRequest, type RelayPortalResponse } from "@t3tools/contracts/relay";
import * as Schema from "effect/Schema";

const validRequest = Schema.is(RelayPortalRequest);
const authorizationPage = /^https:\/\/id\.gmac\.io\/mcp-oauth\/authorize\?[^#\s]+$/u;

/** The browser only hands the relay's one-use receipt back to the account that began sign-in. */
export async function signInToSharedPortal(input: {
  readonly scheme: string | string[] | undefined;
  readonly signal: AbortSignal;
  readonly send: (payload: RelayPortalRequest) => Promise<RelayPortalResponse | null>;
  readonly authorize: (url: string, redirect: string) => Promise<string | null>;
}) {
  const scheme = Array.isArray(input.scheme) ? input.scheme[0] : input.scheme;
  const start = { action: "begin", scheme } as const;
  if (input.signal.aborted || !validRequest(start)) return null;
  const login = await input.send(start);
  const url = login?.authorizationUrl;
  if (!url || !authorizationPage.test(url) || input.signal.aborted) return null;
  const redirect = `${scheme}://callback`;
  const callback = await input.authorize(url, redirect);
  if (callback === null || input.signal.aborted) return "cancelled";
  const prefix = `${redirect}?receipt=`;
  if (!callback.startsWith(prefix)) return null;
  const finish = { action: "finish", receipt: callback.slice(prefix.length) } as const;
  if (!validRequest(finish)) return null;
  const linked = await input.send(finish);
  return linked?.version ? linked : null;
}
