#!/usr/bin/env node
// Signs a test person in to the staging relay's shared Portal, which otherwise needs the mobile app.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer.layer takes `NodeHttp.createServer` as arg
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { RelayPortalResponse, type RelayPortalRequest } from "@t3tools/contracts/relay";
import { buildConnectClerkAuthorizeUrl } from "@t3tools/shared/connectAuth";
import { encodeOidcClientState, oidcJwtClaims } from "@t3tools/shared/oidcAuth";
import * as Console from "effect/Console";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Prompt from "effect/cli/Prompt";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

// Fixed on purpose: this must never reach the production relay, Nathan or Portal.
const relay = "https://relay-stg.gmac.io";
const nathan = "https://nathan-stg.gmac.io";
const redirectUri = relay + "/oauth/callback";
const portalPage = nathan + "/mcp-oauth/authorize?";
const portal = "https://relay-portal-stg.gmac.io/mcp";
// No app handles this scheme on a computer, so the relay's return page stays open.
const scheme = "t3code-preview";
const returnLink = new RegExp(`^${scheme}://callback\\?receipt=([A-Za-z0-9_-]{43})$`, "u");

export class SignInError extends Schema.TaggedError<SignInError>()("RelayStagingSignInError", {
  message: Schema.String,
}) {}
// Replies and causes can carry submitted credentials, so no error includes them.
const refuse = (message: string) => new SignInError({ message });

const Tokens = Schema.Struct({ id_token: Schema.NonEmptyString });

export interface Person {
  /** Opens a page in this person's browser. */
  readonly open: (url: string) => Effect.Effect<void, SignInError>;
  /** Asks for the link on the relay's return page, without showing it. */
  readonly returnLink: Effect.Effect<Redacted.Redacted, SignInError>;
}

const post = Effect.fn("relay.staging.post")(function* <A>(
  request: HttpClientRequest.HttpClientRequest,
  schema: Schema.Decoder<A>,
) {
  const { host } = new URL(request.url);
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.execute(request).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.timeout("40 seconds"),
    Effect.mapError(() => refuse(`No answer from ${host}`)),
  );
  if (response.status !== 200)
    return yield* refuse(`${host} refused with status ${response.status}`);
  return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
    Effect.mapError(() => refuse(`Unexpected answer from ${host}`)),
  );
});

const signIn = Effect.fn("relay.staging.signIn")(function* (clientId: string, person: Person) {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const verifier = Base64Url.encode(yield* random.randomBytes(32));
  const challenge = Base64Url.encode(
    yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)),
  );
  const nonce = Base64Url.encode(yield* random.randomBytes(16));
  const received = yield* Deferred.make<string, SignInError>();
  let state = "";
  const callback = HttpRouter.add(
    "GET",
    "/callback",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const query = new URL(request.originalUrl, relay).searchParams;
      if (query.get("state") !== state)
        return HttpServerResponse.text("This is not the active sign-in.", { status: 400 });
      const code = query.get("code");
      if (!code) {
        yield* Deferred.fail(received, refuse("Staging Nathan did not sign this person in"));
        return HttpServerResponse.text("Not signed in. Return to the terminal.");
      }
      yield* Deferred.succeed(received, code);
      return HttpServerResponse.text("Signed in. Return to the terminal.");
    }),
  );
  const server = yield* NodeHttpServer.make(NodeHttp.createServer, {
    host: "127.0.0.1",
    port: 0,
    disablePreemptiveShutdown: true,
  }).pipe(Effect.mapError(() => refuse("Could not listen for the sign-in on this computer")));
  yield* server.serve(yield* HttpRouter.toHttpEffect(callback));
  if (server.address._tag === "UnixPathAddress")
    return yield* refuse("Could not listen for the sign-in on this computer");
  state = encodeOidcClientState({ nonce, to: `http://127.0.0.1:${server.address.port}/callback` });

  yield* person.open(
    buildConnectClerkAuthorizeUrl({
      authorizationEndpoint: nathan + "/api/auth/oauth2/authorize",
      clientId,
      redirectUri,
      // Without offline_access Nathan issues no refresh token, so nothing outlives this run.
      scopes: ["openid", "email"],
      state,
      challenge,
    }),
  );
  const code = yield* Deferred.await(received).pipe(
    Effect.timeout("10 minutes"),
    Effect.catchTags({
      TimeoutError: () => refuse("Timed out waiting for the Nathan sign-in"),
    }),
  );
  const { id_token: token } = yield* post(
    HttpClientRequest.post(nathan + "/api/auth/oauth2/token").pipe(
      HttpClientRequest.bodyUrlParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        code_verifier: verifier,
        redirect_uri: redirectUri,
      }),
    ),
    Tokens,
  );
  yield* Console.log(`Signed in to staging Nathan as ${oidcJwtClaims(token)?.email ?? "unknown"}`);
  return Redacted.make(token);
}, Effect.scoped);

export const run = Effect.fn("relay.staging.portal")(function* (
  action: "connect" | "status" | "disconnect",
  clientId: string,
  person: Person,
) {
  const token = yield* signIn(clientId, person);
  const send = (payload: RelayPortalRequest) =>
    post(
      HttpClientRequest.post(relay + "/v1/client/gmacko-portal").pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.bodyJsonUnsafe(payload),
      ),
      RelayPortalResponse,
    );

  if (action === "connect") {
    const { authorizationUrl } = yield* send({ action: "begin", scheme });
    if (!authorizationUrl?.startsWith(portalPage))
      return yield* refuse("The relay did not offer staging Nathan's Portal page");
    // Before the browser covers the terminal.
    yield* Console.log(
      "On the next page, untick portal:call and portal:manage. Leave only portal:read, then allow it",
    );
    yield* person.open(authorizationUrl);
    const receipt = returnLink.exec(Redacted.value(yield* person.returnLink).trim())?.[1];
    if (!receipt) return yield* refuse("That is not the relay's return link");
    yield* send({ action: "finish", receipt });
  }
  const { version, access } = yield* send({ action: "status" });
  if (action === "disconnect") {
    if (version) yield* send({ action: "disconnect", version });
    return yield* Console.log("Not connected");
  }
  if (!version) return yield* refuse("Not connected");
  if (access !== "active") return yield* refuse(`Connected, but access is ${access ?? "unknown"}`);
  const held = yield* send({
    action: "manage",
    version,
    input: { endpoint: portal, action: "status" },
  });
  if (!held.portal) return yield* refuse("Connected, but its permissions could not be checked");
  if (held.portal.canManageConnections || held.portal.canRevoke)
    return yield* refuse(
      "Connected, but with portal:manage. Run connect again and leave only portal:read ticked",
    );
  yield* Console.log("Connected, without portal:manage");
  yield* Console.log("The relay can't show whether portal:call was left ticked");
});

const open = Effect.fn("relay.staging.open")(function* (url: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exit = yield* spawner
    .exitCode(ChildProcess.make("open", [url]))
    .pipe(Effect.orElseSucceed(() => 1));
  if (exit !== 0) return yield* refuse("Could not open the browser. Run this on a Mac.");
});

if (import.meta.main) {
  const command = Command.make(
    "gmacko-relay-staging-sign-in",
    {
      action: Argument.Literals("action", ["connect", "status", "disconnect"]),
      clientId: Flag.String("client-id").pipe(
        Flag.withDescription("The staging relay's OIDC_AUDIENCE. It is public."),
      ),
    },
    Effect.fnUntraced(function* ({ action, clientId }) {
      const services = yield* Effect.context<
        ChildProcessSpawner.ChildProcessSpawner | Prompt.Environment
      >();
      yield* run(action, clientId, {
        open: (url) => open(url).pipe(Effect.provideContext(services)),
        returnLink: Prompt.run(
          Prompt.Password({
            message:
              'Untick portal:call and portal:manage, and allow only portal:read. Then copy the address of "Return to T3 Code" and paste it here within 2 minutes',
          }),
        ).pipe(
          Effect.mapError(() => refuse("Cancelled")),
          Effect.provideContext(services),
        ),
      });
    }),
  );
  Command.run(command, { version: "1" }).pipe(
    Effect.tapErrorTag("RelayStagingSignInError", ({ message }) => Console.error(message)),
    Effect.provide([
      NodeServices.layer,
      FetchHttpClient.layer,
      Digest.layerWebCrypto,
      SecureRandom.layerWebCrypto,
    ]),
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
}
