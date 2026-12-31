import { IssueTrackerKind } from "@t3tools/contracts/issue";

export const LINEAR_KIND = IssueTrackerKind.make("linear");
export const LINEAR_HOST = "linear.app";

const ISSUE_KEY = /^([A-Z][A-Z0-9_]*)-[1-9][0-9]*$/;

function supportsLinearTransport(url: URL): boolean {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      (url.hostname === "localhost" ||
        url.hostname === "[::1]" ||
        /^127(?:\.\d{1,3}){3}$/u.test(url.hostname)))
  );
}

/** A server origin uses /graphql. A full endpoint may have a deployment-specific path. */
export function linearApiUrl(value: string): string | null {
  const raw = value.trim();
  // URL.parse repairs missing slashes and discards some control characters and empty credentials.
  if (!/^https?:\/\/[^/@]+(?:\/.*)?$/iu.test(raw) || /[\s\\?#\p{Cc}]/u.test(raw)) return null;
  const url = URL.parse(raw);
  if (!url || !supportsLinearTransport(url) || url.username || url.password) return null;
  if (url.host === LINEAR_HOST) url.hostname = "api.linear.app";
  if (url.pathname === "/") url.pathname = "/graphql";
  return url.href;
}

/**
 * The web host of a Linear-compatible server (Kanbanger, say) from its GraphQL endpoint:
 * `https://tasks.example/graphql` serves issues on `tasks.example`. Null for Linear's own.
 */
export function linearCompatibleWebHost(apiUrl: string): string | null {
  const host = URL.parse(apiUrl)
    ?.host.toLowerCase()
    .replace(/^api\./u, "");
  return host === undefined || host === LINEAR_HOST ? null : host;
}

function issuePath(url: URL) {
  const [, workspace, resource, key] = url.pathname.split("/");
  if (!workspace || resource !== "issue" || key === undefined) return null;
  const scope = ISSUE_KEY.exec(key)?.[1];
  return scope === undefined ? null : { workspace, scope, key };
}

/** Whether `url` has a Linear issue link's shape, on any host. */
export function isLinearShapedIssueUrl(url: URL): boolean {
  return supportsLinearTransport(url) && issuePath(url) !== null;
}

/**
 * `https://linear.app/<workspace>/issue/<TEAM>-<n>[/<slug>]`, keeping the workspace; also on
 * `webHost`, a Linear-compatible server's, which is keyed as Linear so its bindings still match.
 */
export function parseLinearIssueUrl(url: URL, webHost: string | null = null) {
  const host = url.host.toLowerCase();
  if (!supportsLinearTransport(url) || (host !== LINEAR_HOST && host !== webHost)) return null;
  const path = issuePath(url);
  return path === null ? null : { host: LINEAR_HOST, ...path };
}

/** Why a URL shaped like a Linear issue on another host is not read, or null for any other URL. */
export function unreadLinearIssueUrl(url: URL, webHost: string | null): string | null {
  const host = url.host.toLowerCase();
  if (host === LINEAR_HOST || host === webHost || issuePath(url) === null) return null;
  return `No connected Linear account matches ${host}. Configure its endpoint in Settings > Issue trackers > Linear > Server URL, or set T3CODE_LINEAR_API_URL on the server.`;
}
