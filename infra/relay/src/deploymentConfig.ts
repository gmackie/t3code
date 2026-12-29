import type { RelayManagedEndpoint } from "@t3tools/contracts/relay";
import * as Schema from "effect/Schema";

const DNS_LABEL_MAX_LENGTH = 63;
const MANAGED_ENDPOINT_HASH_LENGTH = 16;
const MANAGED_ENDPOINT_TUNNEL_PREFIX = "t3coderelay-managedendpoint";
export const MANAGED_ENDPOINT_ZONE_OWNER_STAGE = "prod";

// Workers Logs bills per GB; keep a sample of console output and uncaught exceptions for
// crashes that never export a span. Invocation logs stay off: they record each request URL
// as received, and request URLs are recorded only by the relay's own spans, which apply
// route redaction before export to Axiom.
export const RELAY_WORKER_OBSERVABILITY = {
  enabled: true,
  logs: { enabled: true, invocationLogs: false, headSamplingRate: 0.01 },
} as const;

export const RELAY_API_SETTINGS = {
  // Alchemy adds new_module_registry by itself. Releases must repeat the live flags exactly.
  compatibility: { date: "2026-05-22", flags: ["nodejs_compat", "new_module_registry"] },
  // Keep sequential Postgres queries near PlanetScale rather than paying one
  // cross-region round trip per query at the user's edge.
  placement: { region: "aws:us-west-2" },
  observability: RELAY_WORKER_OBSERVABILITY,
};

export class RelayPublicDomainLabelTooLongError extends Schema.TaggedError<RelayPublicDomainLabelTooLongError>()(
  "RelayPublicDomainLabelTooLongError",
  {
    stage: Schema.String,
    label: Schema.String,
    maxLength: Schema.Number,
  },
) {
  override get message(): string {
    return `Relay stage '${this.stage}' produces custom domain label '${this.label}' (${this.label.length} characters), exceeding the DNS label limit of ${this.maxLength}.`;
  }
}

function normalizeZoneName(zoneName: string): string {
  return zoneName
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
}

function isDnsName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 253 &&
    name
      .split(".")
      .every(
        (label) =>
          label.length > 0 &&
          label.length <= DNS_LABEL_MAX_LENGTH &&
          /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
      )
  );
}

function stableSuffix(hash: string): string {
  return hash.toLowerCase().slice(0, MANAGED_ENDPOINT_HASH_LENGTH);
}

function appendDnsSafeSuffix(prefix: string, suffix: string): string {
  const truncatedPrefix = prefix
    .slice(0, DNS_LABEL_MAX_LENGTH - suffix.length - 1)
    .replace(/-+$/g, "");
  return `${truncatedPrefix}-${suffix}`;
}

// Match Alchemy's post-stage name sanitization for domains and runtime-created resources.
export function relayStageSlug(stage: string): string {
  return stage
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/g, "-")
    .replaceAll(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function relayResourceNameForStage(name: string, stage: string): string {
  return `${name}-${relayStageSlug(stage)}`;
}

export function relayOwnsManagedEndpointZone(stage: string): boolean {
  return stage === MANAGED_ENDPOINT_ZONE_OWNER_STAGE;
}

/** Prod owns the zone wildcard unless the operator points at a record that already exists. */
export function relayCreatesEdgeWildcardDns(stage: string, wildcardDns: boolean): boolean {
  return relayOwnsManagedEndpointZone(stage) && wildcardDns;
}

export function relayPublicDomainForStage(stage: string, zoneName: string): string {
  const stageSlug = relayStageSlug(stage);
  const relayLabel = stage === "prod" ? "relay" : `relay-${stageSlug}`;
  if (relayLabel.length > DNS_LABEL_MAX_LENGTH) {
    throw new RelayPublicDomainLabelTooLongError({
      stage,
      label: relayLabel,
      maxLength: DNS_LABEL_MAX_LENGTH,
    });
  }
  return `${relayLabel}.${normalizeZoneName(zoneName)}`;
}

export function managedEndpointDigestInput(
  stage: string,
  userId: string,
  environmentId: string,
): string {
  return `${stage}:${userId}:${environmentId}`;
}

export function managedEndpointHostname(stage: string, baseDomain: string, hash: string): string {
  const label = appendDnsSafeSuffix(relayStageSlug(stage), stableSuffix(hash));
  return `${label}.${normalizeZoneName(baseDomain)}`;
}

// One environment per DNS label. The old and new names share a tunnel while
// the infrastructure owner moves its DNS record and stored allocation together.
export function managedIngressHostnames(hostname: string, stage: string, issuer: string): string[] {
  if (stage !== "prod" || issuer !== "https://relay.gmac.io") return [hostname];
  const match = /^(prod-[a-f0-9]{16})\.(gmacko\.com|blder\.bot)$/u.exec(hostname);
  if (!match) return [hostname];
  const aliasZone = match[2] === "gmacko.com" ? "blder.bot" : "gmacko.com";
  return [hostname, `${match[1]}.${aliasZone}`];
}

export function isManagedEndpointHostname(hostname: string, baseDomain: string): boolean {
  const normalizedHostname = normalizeZoneName(hostname);
  const normalizedBaseDomain = normalizeZoneName(baseDomain);
  return (
    hostname === normalizedHostname &&
    isDnsName(normalizedHostname) &&
    isDnsName(normalizedBaseDomain) &&
    normalizedHostname.endsWith(`.${normalizedBaseDomain}`)
  );
}

export function managedEndpointForHostname(hostname: string): RelayManagedEndpoint {
  return {
    httpBaseUrl: `https://${hostname}/`,
    wsBaseUrl: `wss://${hostname}/ws`,
    providerKind: "cloudflare_tunnel",
  };
}

export function t3RelayEndpointForHostname(hostname: string): RelayManagedEndpoint {
  return {
    httpBaseUrl: `https://${hostname}/`,
    wsBaseUrl: `wss://${hostname}/ws`,
    providerKind: "t3_relay",
  };
}

export function managedEndpointTunnelNamePrefix(stage: string): string {
  return `${MANAGED_ENDPOINT_TUNNEL_PREFIX}-${relayStageSlug(stage)}-`;
}

export function managedEndpointTunnelName(stage: string, hash: string): string {
  return `${managedEndpointTunnelNamePrefix(stage)}${stableSuffix(hash)}`;
}

/** Tunnel-name hash covers user and environment; public environment ids alone do not identify an authorized link. */
export const MANAGED_ENDPOINT_KEY_PATTERN = new RegExp(
  `^[0-9a-f]{${MANAGED_ENDPOINT_HASH_LENGTH}}$`,
);

export function managedEndpointTunnelNameForKey(stage: string, endpointKey: string): string {
  return `${managedEndpointTunnelNamePrefix(stage)}${endpointKey}`;
}
