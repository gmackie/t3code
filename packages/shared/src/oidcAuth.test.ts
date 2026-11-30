import { describe, expect, it } from "vite-plus/test";

import {
  DESKTOP_OIDC_LOOPBACK_CALLBACK,
  encodeOidcClientState,
  isAllowedOidcReturnTarget,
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
