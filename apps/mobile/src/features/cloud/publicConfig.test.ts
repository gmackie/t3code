import { describe, expect, it, vi } from "vite-plus/test";

import {
  hasCloudPublicConfig,
  resolveCloudPublicConfig,
  resolveOidcPublicConfig,
} from "./publicConfig";

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {},
    },
  },
}));

describe("resolveCloudPublicConfig", () => {
  it("rejects an insecure relay URL", () => {
    expect(
      resolveCloudPublicConfig({
        clerk: { publishableKey: "pk_test_example", jwtTemplate: "t3-relay" },
        relay: { url: "http://relay.example.test" },
      }),
    ).toEqual({
      clerk: {
        publishableKey: "pk_test_example",
        jwtTemplate: "t3-relay",
      },
      relay: {
        url: null,
      },
      oidc: {
        issuer: null,
        clientId: null,
        redirectUri: null,
      },
      observability: {
        tracesUrl: null,
        tracesDataset: null,
        tracesToken: null,
      },
    });
  });
});

describe("resolveOidcPublicConfig", () => {
  it("derives the relay callback and enables cloud without Clerk", () => {
    const config = resolveCloudPublicConfig({
      relay: { url: "https://relay.gmacko.example" },
      oidc: { issuer: "https://id.example.test/api/auth", clientId: "t3code-gmacko" },
    });

    expect(resolveOidcPublicConfig(config)).toEqual({
      issuer: "https://id.example.test/api/auth",
      clientId: "t3code-gmacko",
      redirectUri: "https://relay.gmacko.example/oauth/callback",
      relayUrl: "https://relay.gmacko.example",
    });
    expect(hasCloudPublicConfig(config)).toBe(true);
  });

  it("stays off when the relay or client id is missing", () => {
    expect(
      resolveOidcPublicConfig(
        resolveCloudPublicConfig({
          oidc: { issuer: "https://id.example.test/api/auth", clientId: "t3code-gmacko" },
        }),
      ),
    ).toBeNull();
    expect(
      resolveOidcPublicConfig(
        resolveCloudPublicConfig({
          relay: { url: "https://relay.gmacko.example" },
          oidc: { issuer: "https://id.example.test/api/auth" },
        }),
      ),
    ).toBeNull();
  });
});
