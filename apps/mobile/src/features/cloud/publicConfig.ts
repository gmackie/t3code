import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import Constants from "expo-constants";
import { relayClerkTokenOptions } from "@t3tools/shared/relayAuth";
import { normalizeSecureRelayUrl, relayIdentityOrigin } from "@t3tools/shared/relayUrl";
import * as Schema from "effect/Schema";

export class CloudPublicConfigMissingError extends Schema.TaggedError<CloudPublicConfigMissingError>()(
  "CloudPublicConfigMissingError",
  {
    key: Schema.Literal("T3CODE_CLERK_JWT_TEMPLATE"),
  },
) {
  override get message(): string {
    return `${this.key} is not configured.`;
  }
}

export interface CloudPublicConfig {
  readonly clerk: {
    readonly publishableKey: string | null;
    readonly jwtTemplate: string | null;
  };
  readonly relay: {
    readonly url: string | null;
  };
  readonly oidc: {
    readonly issuer: string | null;
    readonly clientId: string | null;
    readonly redirectUri: string | null;
  };
  readonly observability: {
    readonly tracesUrl: string | null;
    readonly tracesDataset: string | null;
    readonly tracesToken: string | null;
  };
}

type UntrustedSection<T> = {
  readonly [Key in keyof T]?: unknown;
};

type ExpoExtra =
  | ({
      readonly [Section in keyof CloudPublicConfig]?: UntrustedSection<CloudPublicConfig[Section]>;
    } & {
      readonly hostedAppUrl?: unknown;
    })
  | undefined;

function trimNonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeSecureUrl(value: unknown): string | null {
  const raw = trimNonEmpty(value);
  if (raw === null) {
    return null;
  }
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function normalizeSecureOrigin(value: unknown): string | null {
  const raw = trimNonEmpty(value);
  if (raw === null) {
    return null;
  }
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

export function resolveHostedAppUrl(extra: ExpoExtra = Constants.expoConfig?.extra): string {
  return normalizeSecureOrigin(extra?.hostedAppUrl) ?? DEFAULT_HOSTED_APP_URL;
}

export function resolveCloudPublicConfig(extra: ExpoExtra = Constants.expoConfig?.extra) {
  const relayUrl = normalizeSecureRelayUrl(trimNonEmpty(extra?.relay?.url) ?? "");
  return {
    clerk: {
      publishableKey: trimNonEmpty(extra?.clerk?.publishableKey),
      jwtTemplate: trimNonEmpty(extra?.clerk?.jwtTemplate),
    },
    relay: {
      url: relayUrl,
    },
    oidc: {
      issuer: normalizeSecureUrl(extra?.oidc?.issuer),
      clientId: trimNonEmpty(extra?.oidc?.clientId),
      // The id.gmac.io client is registered with the relay's callback, which
      // forwards to the app scheme carried in the OIDC state.
      redirectUri:
        normalizeSecureUrl(extra?.oidc?.redirectUri) ??
        (relayUrl ? `${relayIdentityOrigin(relayUrl.replace(/\/$/u, ""))}/oauth/callback` : null),
    },
    observability: {
      tracesUrl: normalizeSecureUrl(extra?.observability?.tracesUrl),
      tracesDataset: trimNonEmpty(extra?.observability?.tracesDataset),
      tracesToken: trimNonEmpty(extra?.observability?.tracesToken),
    },
  } satisfies CloudPublicConfig;
}

export interface OidcPublicConfig {
  readonly issuer: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly relayUrl: string;
}

/** Nathan (id.gmac.io) sign-in settings, or null when this build uses Clerk or no cloud at all. */
export function resolveOidcPublicConfig(
  config: CloudPublicConfig = resolveCloudPublicConfig(),
): OidcPublicConfig | null {
  const { issuer, clientId, redirectUri } = config.oidc;
  const relayUrl = config.relay.url;
  if (!issuer || !clientId || !redirectUri || !relayUrl) return null;
  return { issuer, clientId, redirectUri, relayUrl };
}

export function hasCloudPublicConfig(
  config: CloudPublicConfig = resolveCloudPublicConfig(),
): boolean {
  if (resolveOidcPublicConfig(config)) return true;
  return Boolean(config.clerk.publishableKey && config.clerk.jwtTemplate && config.relay.url);
}

type Configured<T> = {
  readonly [Key in keyof T]: NonNullable<T[Key]>;
};

type TracingPublicConfig = Omit<CloudPublicConfig, "observability"> & {
  readonly observability: Configured<CloudPublicConfig["observability"]>;
};

export function hasTracingPublicConfig(
  config: CloudPublicConfig = resolveCloudPublicConfig(),
): config is TracingPublicConfig {
  return Boolean(
    config.observability.tracesUrl &&
    config.observability.tracesDataset &&
    config.observability.tracesToken,
  );
}

export function resolveRelayClerkTokenOptions() {
  const { jwtTemplate } = resolveCloudPublicConfig().clerk;
  if (!jwtTemplate) {
    throw new CloudPublicConfigMissingError({ key: "T3CODE_CLERK_JWT_TEMPLATE" });
  }
  return relayClerkTokenOptions(jwtTemplate);
}
