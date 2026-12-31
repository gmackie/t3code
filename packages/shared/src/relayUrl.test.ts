import { describe, expect, it } from "vite-plus/test";

import { relayIdentityOrigin, isSecureRelayUrl, normalizeSecureRelayUrl } from "./relayUrl.ts";

describe("normalizeSecureRelayUrl", () => {
  it("keeps the production issuer stable only for the exact new transport origin", () => {
    expect(relayIdentityOrigin("https://relay.blder.bot")).toBe("https://relay.gmac.io");
    for (const origin of [
      "https://relay.gmac.io",
      "https://relay.blder.bot:8443",
      "https://relay.blder.bot.example",
      "https://relay-stg.blder.bot",
    ]) {
      expect(relayIdentityOrigin(origin)).toBe(origin);
    }
  });

  it("normalizes secure relay origins", () => {
    expect(normalizeSecureRelayUrl(" https://relay.example.test/// ")).toBe(
      "https://relay.example.test",
    );
    expect(normalizeSecureRelayUrl("https://relay.example.test:8443/")).toBe(
      "https://relay.example.test:8443",
    );
  });

  it.each([
    "http://relay.example.test",
    "https://user:password@relay.example.test",
    "https://relay.example.test/path",
  ])("rejects unsafe relay URL %s", (value) => {
    expect(normalizeSecureRelayUrl(value)).toBeNull();
    expect(isSecureRelayUrl(value)).toBe(false);
  });
});
