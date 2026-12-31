import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { oidcReturnTarget } from "@t3tools/shared/oidcAuth";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as TestConsole from "effect/testing/TestConsole";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { run } from "./gmacko-relay-staging-sign-in.ts";

const receipt = "r".repeat(43);
const link = `t3code-preview://callback?receipt=${receipt}`;
const claims = Buffer.from('{"email":"test@example.test"}').toString("base64url");
const secrets = ["secret-code", receipt, claims];
const portalPage = "https://nathan-stg.gmac.io/mcp-oauth/authorize?state=portal";

/** Staging Nathan, the staging relay and a person's browser, with nothing real behind them. */
const attempt = Effect.fnUntraced(
  function* (
    action: "connect" | "status" | "disconnect",
    change: {
      readonly answer?: string;
      readonly page?: string;
      readonly pasted?: string;
      readonly access?: string;
      readonly manage?: boolean;
    } = {},
  ) {
    const sent: Array<string> = [];
    let version: string | null = action === "connect" ? null : "v1";
    const loopback = yield* HttpClient.HttpClient;
    const servers = HttpClient.make((request, url) =>
      Effect.sync(() => {
        const body =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        const reply = (value: unknown) => HttpClientResponse.fromWeb(request, Response.json(value));
        if (url.href === "https://nathan-stg.gmac.io/api/auth/oauth2/token") {
          sent.push("token");
          assert.include(body, "code=secret-code");
          return reply({ id_token: `h.${claims}.s` });
        }
        assert.strictEqual(url.href, "https://relay-stg.gmac.io/v1/client/gmacko-portal");
        assert.strictEqual(request.headers.authorization, `Bearer h.${claims}.s`);
        const payload = JSON.parse(body) as { action: string; input?: unknown };
        sent.push(payload.action);
        if (payload.action === "begin")
          return reply({ version: null, authorizationUrl: change.page ?? portalPage });
        if (payload.action === "manage") {
          assert.deepStrictEqual(payload.input, {
            endpoint: "https://relay-portal-stg.gmac.io/mcp",
            action: "status",
          });
          const can = change.manage ?? false;
          return reply({
            version,
            portal: {
              endpoint: "https://relay-portal-stg.gmac.io/mcp",
              connections: [],
              environments: [],
              grants: [],
              activity: [],
              canManageConnections: can,
              canManageEnvironments: false,
              canRevoke: can,
            },
          });
        }
        if (payload.action === "finish") version = "v1";
        if (payload.action === "disconnect") version = null;
        return reply({ version, ...(version ? { access: change.access ?? "active" } : {}) });
      }),
    );
    const result = yield* run(action, "client", {
      open: (page) => {
        const url = new URL(page);
        if (page === portalPage) return Effect.void;
        assert.strictEqual(url.origin, "https://nathan-stg.gmac.io");
        const state = url.searchParams.get("state")!;
        const back = new URL(oidcReturnTarget(state)!);
        back.search = new URLSearchParams({
          state,
          ...(change.answer ? { error: change.answer } : { code: "secret-code" }),
        }).toString();
        return loopback.get(back).pipe(Effect.asVoid, Effect.orDie);
      },
      returnLink: Effect.succeed(Redacted.make(change.pasted ?? link)),
    }).pipe(Effect.provideService(HttpClient.HttpClient, servers), Effect.result);
    const shown = [...(yield* TestConsole.logLines), String(result)].join("\n");
    for (const secret of secrets) assert.notInclude(shown, secret);
    return { sent, connected: version !== null, ok: result._tag === "Success", shown };
  },
  Effect.provide([
    NodeServices.layer,
    FetchHttpClient.layer,
    Digest.layerWebCrypto,
    SecureRandom.layerWebCrypto,
  ]),
);

it.effect("connects, reports and disconnects the staging test person", () =>
  Effect.gen(function* () {
    const connected = yield* attempt("connect");
    assert.deepStrictEqual(connected.sent, ["token", "begin", "finish", "status", "manage"]);
    assert.isTrue(connected.ok && connected.connected);
    assert.include(connected.shown, "test@example.test");
    assert.include(connected.shown, "untick portal:call and portal:manage");
    assert.isTrue((yield* attempt("status")).ok);
    assert.isFalse((yield* attempt("status", { access: "restricted" })).ok);
    for (const action of ["connect", "status"] as const) {
      const managing = yield* attempt(action, { manage: true });
      assert.isFalse(managing.ok);
      assert.include(managing.shown, "portal:manage");
    }
    const gone = yield* attempt("disconnect");
    assert.deepStrictEqual(gone.sent, ["token", "status", "disconnect"]);
    assert.isTrue(gone.ok && !gone.connected);
  }),
);

it.effect("stops before it connects anything unexpected", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual((yield* attempt("connect", { answer: "access_denied" })).sent, []);
    for (const page of [
      "https://id.gmac.io/mcp-oauth/authorize?state=portal",
      "https://nathan-stg.gmac.io.example.test/mcp-oauth/authorize?state=portal",
    ])
      assert.deepStrictEqual((yield* attempt("connect", { page })).sent, ["token", "begin"]);
    for (const pasted of ["", receipt, link + "x", link.replace("t3code-preview", "https")])
      assert.deepStrictEqual((yield* attempt("connect", { pasted })).sent, ["token", "begin"]);
  }),
);
