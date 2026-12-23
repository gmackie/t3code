import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpRemoteAuth from "../../mcp/McpRemoteAuth.ts";

const credential = Effect.succeed({
  accessToken: "portal-token",
  grantId: "local",
  clientId: "own-client",
});

/** A machine that holds its own sign-in to the Portal. */
export const signedIn = Layer.succeed(McpRemoteAuth.McpRemoteAuth, {
  accessToken: () => credential,
  refresh: () => credential,
  status: () => Effect.succeed({}),
  signIn: () => Stream.empty,
  signOut: () => Effect.void,
  complete: () => Effect.succeed("gmacko"),
  resolveServer: () => Effect.die("unexpected server lookup"),
});
