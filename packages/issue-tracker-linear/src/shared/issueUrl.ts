import { IssueTrackerKind } from "@t3tools/contracts";

export const LINEAR_KIND = IssueTrackerKind.make("linear");
export const LINEAR_HOST = "linear.app";

const ISSUE_KEY = /^([A-Z][A-Z0-9_]*)-[1-9][0-9]*$/;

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
  return url.protocol === "https:" && issuePath(url) !== null;
}

/**
 * `https://linear.app/<workspace>/issue/<TEAM>-<n>[/<slug>]`, keeping the workspace; also on
 * `webHost`, a Linear-compatible server's, which is keyed as Linear so its bindings still match.
 */
export function parseLinearIssueUrl(url: URL, webHost: string | null = null) {
  const host = url.host.toLowerCase();
  if (url.protocol !== "https:" || (host !== LINEAR_HOST && host !== webHost)) return null;
  const path = issuePath(url);
  return path === null ? null : { host: LINEAR_HOST, ...path };
}

/** Why a URL shaped like a Linear issue on another host is not read, or null for any other URL. */
export function unreadLinearIssueUrl(url: URL, webHost: string | null): string | null {
  const host = url.host.toLowerCase();
  if (host === LINEAR_HOST || host === webHost || issuePath(url) === null) return null;
  return webHost === null
    ? `${host} looks like a Linear-compatible tracker, but T3 Code's Linear tracker reads linear.app. Set T3CODE_LINEAR_API_URL on the server to ${host}'s GraphQL endpoint to link its issues.`
    : `T3 Code's Linear tracker reads ${webHost}, not ${host}.`;
}
