import { oidcReturnTarget } from "@t3tools/shared/oidcAuth";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  base64UrlBytes,
  buildAuthorizeUrl,
  parseCallbackUrl,
  sessionEmail,
  sessionFromTokenResponse,
} from "./oidcSession";

vi.mock("expo-constants", () => ({ default: { expoConfig: { scheme: "t3code-gmacko" } } }));
vi.mock("expo-crypto", () => ({}));
vi.mock("expo-secure-store", () => ({}));
vi.mock("expo-web-browser", () => ({}));

const config = {
  issuer: "https://id.example.test/api/auth",
  clientId: "t3code-gmacko",
  redirectUri: "https://relay.example.test/oauth/callback",
  relayUrl: "https://relay.example.test",
};

function idToken(claims: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    base64UrlBytes(new TextEncoder().encode(JSON.stringify(value)));
  return `${encode({ alg: "EdDSA" })}.${encode(claims)}.signature`;
}

describe("parseCallbackUrl", () => {
  it("reads the code from the URL the relay forwards to", () => {
    // The relay's 302 inserts a slash before the query.
    expect(parseCallbackUrl("t3code-gmacko://callback/?code=a%2Bb&state=s1")).toEqual({
      code: "a+b",
      state: "s1",
    });
  });

  it("reports a provider error", () => {
    expect(
      parseCallbackUrl("t3code-gmacko://callback?error=access_denied&error_description=Denied"),
    ).toEqual({ error: "Denied" });
  });

  it("rejects a callback without a code", () => {
    expect(parseCallbackUrl("t3code-gmacko://callback?state=s1")).toBeNull();
    expect(parseCallbackUrl("t3code-gmacko://callback")).toBeNull();
  });
});

describe("buildAuthorizeUrl", () => {
  it("uses the relay redirect and a state the relay forwards to the app", () => {
    const state = "eyJuIjoibiIsInRvIjoidDNjb2RlLWdtYWNrbzovL2NhbGxiYWNrIn0";
    const url = new URL(buildAuthorizeUrl({ config, state, challenge: "c" }));

    expect(url.origin + url.pathname).toBe("https://id.example.test/api/auth/oauth2/authorize");
    expect(url.searchParams.get("redirect_uri")).toBe(config.redirectUri);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toContain("offline_access");
    expect(oidcReturnTarget(url.searchParams.get("state")!)).toBe("t3code-gmacko://callback");
  });
});

describe("sessionFromTokenResponse", () => {
  it("builds a session from the ID token's subject", () => {
    const token = idToken({ sub: "user-1", email: "me@example.test" });
    const session = sessionFromTokenResponse(
      { id_token: token, refresh_token: "r1", expires_in: 600 },
      null,
      1_000,
    );

    expect(session).toEqual({
      idToken: token,
      refreshToken: "r1",
      sub: "user-1",
      expiresAtEpochMs: 601_000,
    });
    expect(sessionEmail(session!)).toBe("me@example.test");
  });

  it("keeps the previous refresh token when a refresh omits it", () => {
    const previous = {
      idToken: idToken({ sub: "user-1" }),
      refreshToken: "r1",
      sub: "user-1",
      expiresAtEpochMs: 0,
    };
    const next = sessionFromTokenResponse({ id_token: idToken({ sub: "user-1" }) }, previous, 0);

    expect(next?.refreshToken).toBe("r1");
  });

  it("rejects a response without a usable ID token", () => {
    expect(sessionFromTokenResponse({ access_token: "a" }, null, 0)).toBeNull();
    expect(sessionFromTokenResponse({ id_token: idToken({}) }, null, 0)).toBeNull();
  });
});
