import { type GmackoReleaseInput, gmackoReleaseTools } from "@t3tools/contracts";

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
}

const { relay_release_plan, relay_release_status } = gmackoReleaseTools;

export const RELAY_SITES = {
  staging: {
    stage: "staging",
    service: /^https:\/\/[a-z0-9][a-z0-9-]{0,50}-stg\.gmac\.io$/,
    portalOrigin: "https://relay-portal-stg.gmac.io",
    audience: "https://gatekeeper-relay-stg.gmac.io/mcp",
    target: "worker:gmacko-relay:staging",
    tools: gmackoReleaseTools,
  },
  // Reading only, by the owner's decision. No setting, key or approval adds a tool here.
  production: {
    stage: "production",
    service: /^https:\/\/relay-access\.gmac\.io$/,
    // Not decided yet, so the reviewed setting names it.
    portalOrigin: null,
    audience: "https://gatekeeper-relay.gmac.io/mcp",
    target: "worker:gmacko-relay:production",
    tools: { relay_release_plan, relay_release_status },
  },
} as const;

/** The installation a reviewed setting names, or nothing when its addresses don't belong to it. */
export function relaySite(profile: {
  readonly stage?: RelayStage;
  readonly origin: string;
  readonly portalOrigin?: string;
  readonly tools: ReadonlyArray<string>;
}): RelaySite | undefined {
  const { service, ...site } = RELAY_SITES[profile.stage ?? "staging"];
  if (!service.test(profile.origin)) return undefined;
  if (site.stage === "staging") return profile.portalOrigin === undefined ? site : undefined;
  const { portalOrigin } = profile;
  const known =
    portalOrigin !== undefined &&
    /^https:\/\/[a-z0-9-]{1,63}\.gmac\.io$/.test(portalOrigin) &&
    !portalOrigin.endsWith("-stg.gmac.io") &&
    profile.tools.every((tool) => Object.hasOwn(site.tools, tool));
  return known ? { ...site, portalOrigin } : undefined;
}
