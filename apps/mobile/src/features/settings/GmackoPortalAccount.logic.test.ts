import type { RelayPortalRequest } from "@t3tools/contracts/relay";
import { describe, expect, it } from "vite-plus/test";

import { signInToSharedPortal } from "./GmackoPortalAccount.logic";

const authorizationUrl = "https://id.gmac.io/mcp-oauth/authorize?state=test";
const receipt = "a".repeat(43);
const redirect = "t3code-gmacko://callback";
const callback = `${redirect}?receipt=${receipt}`;

function signInAttempt() {
  const controller = new AbortController();
  const requests: RelayPortalRequest[] = [];
  return {
    requests,
    controller,
    scheme: "t3code-gmacko",
    signal: controller.signal,
    send: (request: RelayPortalRequest) => {
      requests.push(request);
      return Promise.resolve(
        request.action === "begin" ? { version: null, authorizationUrl } : { version: "linked" },
      );
    },
  };
}

describe("shared portal sign-in", () => {
  it("exchanges one receipt only after returning to this build from the portal issuer", async () => {
    const attempt = signInAttempt();
    const result = await signInToSharedPortal({
      ...attempt,
      authorize: (url, target) => {
        expect(url).toBe(authorizationUrl);
        expect(target).toBe(redirect);
        return Promise.resolve(callback);
      },
    });
    expect(result).toEqual({ version: "linked" });
    expect(attempt.requests).toEqual([
      { action: "begin", scheme: "t3code-gmacko" },
      { action: "finish", receipt },
    ]);
  });

  it("does not open a different issuer or forward an unsupported app scheme", async () => {
    const attempt = signInAttempt();
    const authorize = () => {
      throw new Error("Unexpected browser launch");
    };
    expect(await signInToSharedPortal({ ...attempt, scheme: "other", authorize })).toBeNull();
    expect(attempt.requests).toHaveLength(0);
    expect(
      await signInToSharedPortal({
        ...attempt,
        send: () =>
          Promise.resolve({
            version: null,
            authorizationUrl: authorizationUrl.replace("id.gmac.io", "id.gmac.io.example"),
          }),
        authorize,
      }),
    ).toBeNull();
  });

  it("rejects callbacks from another build, lookalike hosts and ambiguous receipts", async () => {
    for (const url of [
      callback.replace("gmacko", "dev"),
      callback.replace("callback", "callback.example"),
      callback + "&receipt=" + receipt,
      callback + "#secret",
      callback + "&code=secret",
      callback.slice(0, -1),
    ]) {
      const attempt = signInAttempt();
      expect(
        await signInToSharedPortal({ ...attempt, authorize: () => Promise.resolve(url) }),
      ).toBeNull();
      expect(attempt.requests).toHaveLength(1);
    }
  });

  it("drops a valid receipt if the user changes accounts while the browser is open", async () => {
    const attempt = signInAttempt();
    const result = await signInToSharedPortal({
      ...attempt,
      authorize: () => {
        attempt.controller.abort();
        return Promise.resolve(callback);
      },
    });
    expect(result).toBe("cancelled");
    expect(attempt.requests).toHaveLength(1);
  });
});
