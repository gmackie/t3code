import { type GmackoReleaseInput, gmackoReleaseTools } from "@t3tools/contracts/gmackoRelease";

type Tool = GmackoReleaseInput["tool"];

export type RelayStage = "staging" | "production";

/** One installation of the relay checks. Nothing from one works in the other. */
export interface RelaySite {
  readonly stage: RelayStage;
  readonly portalOrigin: string;
  readonly audience: string;
  readonly target: string;
  /** Every call T3 can build for it. A tool that isn't here has no bytes to sign. */
  readonly tools: Partial<Record<Tool, (typeof gmackoReleaseTools)[Tool]>>;
  /** Writes one named machine may sign with a key that another program could copy. */
  readonly copyableKeyWrites: ReadonlyArray<Tool>;
}

const { relay_release_plan, relay_release_status } = gmackoReleaseTools;

const RELAY_SITES = {
  staging: {
    stage: "staging",
    issuer: "https://nathan-stg.gmac.io/api/auth",
    service: /^https:\/\/[a-z0-9][a-z0-9-]{0,50}-stg\.gmac\.io$/,
    portalOrigin: "https://relay-portal-stg.gmac.io",
    audience: "https://gatekeeper-relay-stg.gmac.io/mcp",
    target: "worker:gmacko-relay:staging",
    tools: gmackoReleaseTools,
    // The owner's one exception, 2026-12-23. A request only opens a review that a person decides.
    copyableKeyWrites: ["relay_release_request", "relay_release_reconcile"],
  },
  // Reading only, by the owner's decision. No setting, key or approval adds a tool here.
  production: {
    stage: "production",
    issuer: "https://id.gmac.io/api/auth",
    service: /^https:\/\/relay-access\.gmac\.io$/,
    // Not decided yet, so the reviewed setting names it.
    portalOrigin: null,
    audience: "https://gatekeeper-relay.gmac.io/mcp",
    target: "worker:gmacko-relay:production",
    tools: { relay_release_plan, relay_release_status },
    copyableKeyWrites: [],
  },
} as const;

/** The installation a reviewed setting names, or nothing when a value belongs to another one. */
export function relaySite(profile: {
  readonly stage?: RelayStage;
  readonly origin: string;
  readonly subjectId: string;
  readonly portalOrigin?: string;
  readonly tools: ReadonlyArray<string>;
}): RelaySite | undefined {
  const { issuer, service, ...site } = RELAY_SITES[profile.stage ?? "staging"];
  if (
    !service.test(profile.origin) ||
    !profile.subjectId.startsWith(`principal:${encodeURIComponent(issuer)}:sub:`)
  ) {
    return undefined;
  }
  if (site.stage === "staging") return profile.portalOrigin === undefined ? site : undefined;
  const { portalOrigin } = profile;
  const known =
    portalOrigin !== undefined &&
    /^https:\/\/[a-z0-9-]{1,63}\.gmac\.io$/.test(portalOrigin) &&
    !portalOrigin.endsWith("-stg.gmac.io") &&
    profile.tools.every((tool) => Object.hasOwn(site.tools, tool));
  return known ? { ...site, portalOrigin } : undefined;
}
