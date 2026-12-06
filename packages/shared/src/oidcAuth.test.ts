import { describe, expect, it } from "vite-plus/test";

import {
  DESKTOP_OIDC_LOOPBACK_CALLBACK,
  encodeOidcClientState,
  extractOidcErrorMessage,
  isAllowedOidcReturnTarget,
  oidcIdTokenExpiryMs,
  oidcJwtClaims,
  oidcLoopbackAuthorizationRequest,
  oidcLoopbackCallbackUrl,
  oidcReturnTarget,
  oidcSignInReturn,
} from "./oidcAuth.ts";

describe("oidc return targets", () => {
  it("allows the CLI loopback and the gmacko app scheme", () => {
    expect(isAllowedOidcReturnTarget("http://127.0.0.1:34338/callback")).toBe(true);
    expect(isAllowedOidcReturnTarget("http://localhost:5733/oauth/callback")).toBe(true);
    expect(isAllowedOidcReturnTarget("t3code-gmacko://callback")).toBe(true);
  });

  it("rejects public hosts, missing ports, and embedded credentials", () => {
    expect(isAllowedOidcReturnTarget("https://relay.gmacko.com/oauth/callback")).toBe(false);
    expect(isAllowedOidcReturnTarget("http://127.0.0.1/callback")).toBe(false);
    expect(isAllowedOidcReturnTarget("http://user:pass@127.0.0.1:34338/callback")).toBe(false);
    expect(isAllowedOidcReturnTarget("http://127.0.0.1:34338/elsewhere")).toBe(false);
  });

  it("reads only an allowed target out of the client state", () => {
    const state = encodeOidcClientState({
      nonce: "nonce",
      to: "http://127.0.0.1:34338/callback",
    });
    expect(oidcReturnTarget(state)).toBe("http://127.0.0.1:34338/callback");
    expect(
      oidcReturnTarget(
        encodeOidcClientState({ nonce: "nonce", to: "https://evil.example/callback" }),
      ),
    ).toBeNull();
    expect(oidcReturnTarget(encodeOidcClientState({ nonce: "nonce" }))).toBeNull();
    expect(oidcReturnTarget("not-state")).toBeNull();
  });
});

describe("oidc sign-in return", () => {
  it("returns web pages on loopback to themselves", () => {
    expect(oidcSignInReturn("http://127.0.0.1:3773", true)).toEqual({
      kind: "page",
      to: "http://127.0.0.1:3773/oauth/callback",
    });
  });

  it("sends the desktop app through its loopback receiver", () => {
    expect(oidcSignInReturn("t3code://app", true)).toEqual({
      kind: "desktop-loopback",
      to: DESKTOP_OIDC_LOOPBACK_CALLBACK,
    });
    expect(isAllowedOidcReturnTarget(DESKTOP_OIDC_LOOPBACK_CALLBACK)).toBe(true);
  });

  it("falls back to the relay's code page elsewhere", () => {
    expect(oidcSignInReturn("https://app.t3.codes", false)).toEqual({ kind: "none" });
    expect(oidcSignInReturn("t3code://app", false)).toEqual({ kind: "none" });
  });
});

describe("oidc loopback requests", () => {
  const authorize = (to?: string) => {
    const url = new URL("https://id.gmac.io/api/auth/oauth2/authorize");
    url.searchParams.set("state", encodeOidcClientState({ nonce: "n", ...(to ? { to } : {}) }));
    return url.toString();
  };

  it("accepts only an https authorize URL returning to 127.0.0.1", () => {
    const request = oidcLoopbackAuthorizationRequest(authorize("http://127.0.0.1:34339/callback"));
    expect(request.returnTo).toBe("http://127.0.0.1:34339/callback");
    expect(() => oidcLoopbackAuthorizationRequest(authorize())).toThrow();
    expect(() => oidcLoopbackAuthorizationRequest(authorize("t3code-gmacko://callback"))).toThrow();
    expect(() =>
      oidcLoopbackAuthorizationRequest(
        authorize("http://127.0.0.1:34339/callback").replace("https:", "http:"),
      ),
    ).toThrow();
  });

  it("accepts only a callback for the active state with one code", () => {
    const to = "http://127.0.0.1:34339/callback";
    expect(oidcLoopbackCallbackUrl("/callback?code=c&state=s", to, "s")).toBe(
      "http://127.0.0.1:34339/callback?code=c&state=s",
    );
    expect(() => oidcLoopbackCallbackUrl("/callback?code=c&state=x", to, "s")).toThrow();
    expect(() => oidcLoopbackCallbackUrl("/callback?state=s", to, "s")).toThrow();
    expect(() => oidcLoopbackCallbackUrl("/other?code=c&state=s", to, "s")).toThrow();
    expect(() => oidcLoopbackCallbackUrl("/callback?code=a&code=b&state=s", to, "s")).toThrow();
  });
});

describe("oidc token helpers", () => {
  const jwt = (claims: Record<string, unknown>) => {
    const enc = (value: unknown) =>
      btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    return `${enc({ alg: "EdDSA" })}.${enc(claims)}.sig`;
  };

  it("reads claims and respects the ID token's own exp over a longer expires_in", () => {
    const token = jwt({
      sub: "user-1",
      email: "me@gmac.io",
      exp: 1_200,
      iss: "https://id.gmac.io/api/auth",
    });
    expect(oidcJwtClaims(token)).toEqual({
      sub: "user-1",
      email: "me@gmac.io",
      exp: 1_200,
      iss: "https://id.gmac.io/api/auth",
    });
    expect(oidcIdTokenExpiryMs(token, 3600, 1_000_000)).toBe(1_200_000);
  });

  it("extracts OAuth2 error details from JSON error bodies", () => {
    expect(
      extractOidcErrorMessage(
        400,
        JSON.stringify({ error: "invalid_grant", error_description: "Refresh token expired" }),
        "id.gmac.io token request failed",
      ),
    ).toBe("id.gmac.io token request failed (400: invalid_grant: Refresh token expired)");
    expect(extractOidcErrorMessage(502, "<html>bad gateway</html>", "Token refresh failed")).toBe(
      "Token refresh failed (502)",
    );
  });
});
