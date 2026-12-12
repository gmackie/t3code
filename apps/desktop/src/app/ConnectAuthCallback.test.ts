// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Tests exercise the real loopback listener without id.gmac.io.
import * as NodeHttp from "node:http";
import { describe, expect, it } from "vite-plus/test";
import { encodeOidcClientState } from "@t3tools/shared/oidcAuth";
import { receiveConnectAuthCallback } from "./ConnectAuthCallback.ts";

async function freePort() {
  const server = NodeHttp.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("address");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

function authorizeUrl(port: number) {
  const url = new URL("https://id.gmac.io/api/auth/oauth2/authorize");
  url.search = new URLSearchParams({
    client_id: "t3code-gmacko",
    redirect_uri: "https://relay.gmacko.com/oauth/callback",
    response_type: "code",
    state: encodeOidcClientState({ nonce: "n", to: `http://127.0.0.1:${port}/callback` }),
  }).toString();
  return url.toString();
}

describe("desktop gmackonnect callback", () => {
  it("listens before opening the browser and returns only the callback for this sign-in", async () => {
    const port = await freePort();
    const url = authorizeUrl(port);
    const state = new URL(url).searchParams.get("state")!;
    const received = await receiveConnectAuthCallback(url, async (opened) => {
      expect(opened).toBe(url);
      const foreign = await fetch(`http://127.0.0.1:${port}/callback?code=x&state=other`);
      expect(foreign.status).toBe(400);
      const ok = await fetch(
        `http://127.0.0.1:${port}/callback?code=abc&state=${encodeURIComponent(state)}`,
      );
      expect(ok.status).toBe(200);
      expect(ok.headers.get("cache-control")).toBe("no-store");
      expect(await ok.text()).not.toContain("abc");
      return true;
    });
    const callback = new URL(received);
    expect(callback.searchParams.get("code")).toBe("abc");
    expect(callback.searchParams.get("state")).toBe(state);
  });

  it("refuses an authorize URL without a loopback return target", async () => {
    let opened = false;
    const url = new URL(authorizeUrl(await freePort()));
    url.searchParams.set("state", encodeOidcClientState({ nonce: "n" }));
    await expect(
      receiveConnectAuthCallback(url.toString(), async () => {
        opened = true;
        return true;
      }),
    ).rejects.toThrow("Invalid gmackonnect sign-in request.");
    expect(opened).toBe(false);
  });

  it("lets a new sign-in replace one still waiting on the same port", async () => {
    const port = await freePort();
    const url = authorizeUrl(port);
    const first = receiveConnectAuthCallback(url, async () => true);
    const firstSettled = first.then(
      () => "resolved",
      (error: Error) => error.message,
    );
    const second = receiveConnectAuthCallback(url, async () => {
      const state = new URL(url).searchParams.get("state")!;
      await fetch(`http://127.0.0.1:${port}/callback?code=two&state=${encodeURIComponent(state)}`);
      return true;
    });
    expect(await firstSettled).toBe("Sign-in cancelled on this computer.");
    expect(new URL(await second).searchParams.get("code")).toBe("two");
  });
});
