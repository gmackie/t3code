import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({
    APP_VARIANT: process.env.APP_VARIANT,
    SENTRY_DSN: process.env.SENTRY_DSN,
    T3CODE_HOSTED_APP_URL: process.env.T3CODE_HOSTED_APP_URL,
    ...(process.env.APP_VARIANT === "proof"
      ? {
          EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_live_local",
          T3CODE_MOBILE_VERSION: "9.8.7",
          T3CODE_OIDC_ISSUER: "https://id.example.com",
          T3CODE_PROOF_BUILD_NUMBER: "42",
          T3CODE_RELAY_URL: "https://relay.example.com",
        }
      : {}),
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, production, gmacko, or proof.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

it("adds a configured hosted app domain while keeping app.t3.codes recognized on gmacko builds", async () => {
  vi.stubEnv("T3CODE_HOSTED_APP_URL", "https://t3.gmac.io");
  const config = await loadConfig("gmacko");
  expect(config.ios?.bundleIdentifier).toBe("com.gmacko.t3code");
  expect(config.ios?.associatedDomains).toEqual(["applinks:app.t3.codes", "applinks:t3.gmac.io"]);
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host: "app.t3.codes", pathPrefix: "/threads/" },
    { scheme: "https", host: "t3.gmac.io", pathPrefix: "/threads/" },
  ]);
  expect(config.extra?.hostedAppUrl).toBe("https://t3.gmac.io");
});

const DEFAULT_SENTRY_DSN =
  "https://ff3d4e9c932ecc600f0c20c5c5546995@o4509749405810688.ingest.us.sentry.io/4512548259299328";
const CUSTOM_SENTRY_DSN = "https://abc123@o1.ingest.sentry.io/42";

it.each([
  ["development", undefined, null],
  ["development", CUSTOM_SENTRY_DSN, CUSTOM_SENTRY_DSN],
  ["preview", undefined, DEFAULT_SENTRY_DSN],
  ["gmacko", undefined, DEFAULT_SENTRY_DSN],
  ["production", undefined, DEFAULT_SENTRY_DSN],
  ["production", ` ${CUSTOM_SENTRY_DSN} `, CUSTOM_SENTRY_DSN],
  ["production", "$SENTRY_DSN", DEFAULT_SENTRY_DSN],
  ["development", "https://sentry.io/not-a-dsn", null],
])(
  "resolves the Sentry DSN for APP_VARIANT=%j and SENTRY_DSN=%j",
  async (variant, dsn, expected) => {
    vi.stubEnv("SENTRY_DSN", dsn);
    const config = await loadConfig(variant);
    expect(config.extra?.sentry).toEqual({ dsn: expected });
  },
);

it("keeps local accounts, relays, telemetry and updates out of Runway proof builds", async () => {
  vi.stubEnv("SENTRY_DSN", CUSTOM_SENTRY_DSN);
  vi.stubEnv("T3CODE_RELAY_URL", "https://relay.example.com");
  vi.stubEnv("EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY", "pk_live_local");
  const config = await loadConfig("proof");
  expect(config).toMatchObject({
    version: "9.8.7",
    ios: {
      bundleIdentifier: "com.gmacko.t3code.proof",
      buildNumber: "42",
      associatedDomains: [],
    },
    android: { package: "com.gmacko.t3code.proof", versionCode: 42, intentFilters: [] },
    extra: {
      relay: { url: null },
      oidc: { issuer: null },
      clerk: { publishableKey: null },
      sentry: { dsn: null },
    },
  });
  // Runway rejects a binary that carries an update URL, even with updates off.
  expect(config.updates).toEqual({ enabled: false, checkAutomatically: "NEVER" });
  expect(process.env.SENTRY_DSN).toBeUndefined();
  expect(process.env.T3CODE_RELAY_URL).toBeUndefined();
  expect(process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY).toBeUndefined();
});
