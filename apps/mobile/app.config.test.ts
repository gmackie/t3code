import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: process.env.APP_VARIANT, SENTRY_DSN: process.env.SENTRY_DSN }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, production, or gmacko.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["development", "com.t3tools.t3code.dev"],
  ["preview", "com.t3tools.t3code.preview"],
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
