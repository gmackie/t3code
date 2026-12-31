import "./testing/noNetwork.ts";

// oxlint-disable-next-line effecttsgo/node-builtin-import -- checks T3's signing and hashing with another implementation.
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type RelayEnrollmentAction,
  RelayEnrollmentError,
} from "@t3tools/contracts/relayEnrollment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { decodeProtectedHeader, importJWK, jwtVerify } from "jose";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import productionVectors from "./fixtures/relay-signing-vectors-production.json" with { type: "json" };
import stagingVectors from "./fixtures/relay-signing-vectors.json" with { type: "json" };
import * as MachineKeys from "./MachineKeys.ts";
import * as MachineKeyStore from "./MachineKeyStore.ts";
import * as RelayEnrollment from "./RelayEnrollment.ts";
import * as RelayPortal from "./RelayPortal.ts";
import { signedIn } from "./testing/signedIn.ts";

const DAY = 86_400_000;
const origin = "https://relay-dummy-stg.gmac.io";
const profile = {
  origin,
  subjectId: "principal:https%3A%2F%2Fnathan-stg.gmac.io%2Fapi%2Fauth:sub:person",
  agentId: "agent",
  workspaceId: "workspace",
  projectId: "project",
  accountId: "account",
  portalClientId: "portal-client",
  directClientId: "runway-client",
  revision: "f".repeat(64),
  tools: ["relay_release_plan"],
  days: 30,
};

const production = {
  ...profile,
  stage: "production",
  subjectId: "principal:https%3A%2F%2Fid.gmac.io%2Fapi%2Fauth:sub:person",
  origin: "https://relay-access.gmac.io",
  portalOrigin: "https://relay-dummy.gmac.io",
};

const portalIds = {
  signInClientId: "own-client",
  signInGrantId: "sign-in-grant",
  portalGrantId: "portal-grant",
  gatewayGrantId: "gateway-grant",
};

interface Row {
  status: string;
  publicKey: string;
  message: string;
  replaces: unknown;
  lostKey: unknown;
  validUntil: number;
}

const codeOf = (message: string) => {
  const bits = [...NodeCrypto.createHash("sha256").update(message).digest().subarray(0, 5)]
    .map((byte) => byte.toString(2).padStart(8, "0"))
    .join("");
  const text = bits.replace(
    /.{5}/g,
    (five) => "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[Number.parseInt(five, 2)]!,
  );
  return `${text.slice(0, 4)}-${text.slice(4)}`;
};

const ownPortalServer = (origin = "https://relay-portal-stg.gmac.io") =>
  ({
    enabled: true,
    transport: {
      type: "http",
      url: `${origin}/mcp`,
      headers: [],
      auth: { type: "oauth", scopes: ["portal:read", "portal:call"] },
    },
  }) as const;

/** Gatekeeper's machine endpoint, from its contract at mono a8048198caa28359638833c4fce27781f41f6572. */
function gatekeeper(
  now: () => number,
  {
    origin = profile.origin,
    portalOrigin = "https://relay-portal-stg.gmac.io",
    stage: enrolledStage = "staging",
    subjectId: person = profile.subjectId,
    tools: askedTools = profile.tools,
    days = profile.days,
  }: {
    origin?: string;
    portalOrigin?: string;
    stage?: string;
    subjectId?: string;
    tools?: string[];
    days?: number;
  },
) {
  const rows = new Map<string, Row>();
  const used = new Set<unknown>();
  const messages: string[] = [];
  const state = {
    reply: undefined as (() => Response) | undefined,
    loseReply: false,
    code: "",
    ids: () => Response.json(portalIds),
  };
  const refused = (status = 403, reason?: string) =>
    Response.json(
      { status: "refused", ...(reason ? { reason } : {}) },
      { status, headers: { date: DateTime.toDateUtc(DateTime.makeUnsafe(now())).toUTCString() } },
    );
  const answer = async (request: Request) => {
    const message = await request.text();
    messages.push(message);
    expect(request.url).toBe(`${origin}/machine/v1`);
    expect(request.headers.get("content-type")).toBe("application/jose");
    for (const name of ["origin", "cookie", "authorization", "traceparent", "b3"]) {
      expect(request.headers.has(name)).toBe(false);
    }
    const header = decodeProtectedHeader(message);
    const kid = String(header.kid);
    expect(header).toEqual({ alg: "EdDSA", typ: "relay-machine+jwt", kid });
    const hint = JSON.parse(Buffer.from(message.split(".")[1]!, "base64url").toString());
    const row = rows.get(kid);
    const publicKey = hint.op === "enroll" ? hint.publicKey : row?.publicKey;
    if (publicKey === undefined) return refused();
    const { payload } = await jwtVerify(
      message,
      await importJWK({ kty: "OKP", crv: "Ed25519", x: publicKey }, "EdDSA"),
      {
        audience: `${origin}/machine/v1`,
        currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(now())),
      },
    );
    const { iss, aud, iat, exp, jti, stage, op, ...extra } = payload;
    expect([iss, aud, stage]).toEqual(["machine", `${origin}/machine/v1`, enrolledStage]);
    expect(exp! - iat!).toBe(op === "enroll" ? 600 : 30);
    if (iat! * 1000 > now()) return refused(403, "time");
    if (op === "enroll") {
      const {
        origin: _origin,
        subjectId: _subject,
        portalClientId: _portal,
        directClientId: _direct,
        revision: _revision,
        ...reviewed
      } = profile;
      const claims = { ...reviewed, tools: askedTools, days, directGrantId: "grant" };
      const { replaces, lostKey, ...rest } = extra;
      expect([undefined, true]).toContain(lostKey);
      expect(lostKey && replaces).toBeUndefined();
      expect(rest).toEqual({ ...claims, ...portalIds, sub: person, publicKey });
      expect(kid).toBe(
        NodeCrypto.createHash("sha256")
          .update(`relay-machine/v2\n${enrolledStage}\nEdDSA\n${publicKey}`)
          .digest("hex"),
      );
      if (row && (row.status !== "pending" || row.message !== message)) return refused(409);
      rows.set(kid, { status: "pending", publicKey, message, replaces, lostKey, validUntil: 0 });
      return Response.json(
        { status: "pending", code: state.code || codeOf(message), requestExpiresAt: exp! * 1000 },
        { status: 202 },
      );
    }
    expect(used.has(jti)).toBe(false);
    used.add(jti);
    if (op === "status") {
      expect(extra).toEqual({});
      return Response.json(
        row!.status === "active"
          ? {
              status: "active",
              tools: profile.tools,
              validUntil: row!.validUntil,
              renewFrom: row!.validUntil - 7 * DAY,
            }
          : { status: row!.status },
      );
    }
    if (op === "session.open" && row!.status === "active") {
      expect(extra).toEqual({ hours: 12 });
      return Response.json(
        { sessionId: "session-1", expiresAt: now() + 12 * 3_600_000 },
        { status: 201 },
      );
    }
    if (op === "session.end") {
      expect(extra).toEqual({ sessionId: "session-1" });
      return Response.json({ ended: true });
    }
    if (op === "revoke") {
      expect(extra).toEqual({});
      row!.status = "revoked";
      return Response.json({ status: "revoked" });
    }
    return refused();
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url === `${portalOrigin}/relay/enrollment-ids`) {
      expect(request.headers.get("authorization")).toBe("Bearer portal-token");
      return state.ids();
    }
    if (state.reply) return state.reply();
    const reply = await answer(request);
    if (state.loseReply) throw new TypeError("connection lost");
    return reply;
  };
  const latest = () => [...rows.values()].at(-1)!;
  const approve = () => {
    const row = latest();
    for (const [kid, old] of rows) {
      if (kid === row.replaces || (row.lostKey && old.status === "active")) old.status = "revoked";
    }
    row.status = "active";
    row.validUntil = now() + 30 * DAY;
  };
  return { fetch, rows, messages, state, latest, approve, refused };
}

// Untraced: a span would record the returned keys, which the leak test searches spans for.
const setup = Effect.fnUntraced(function* (
  config = JSON.stringify(profile),
  options: { readonly ownPortal?: boolean; readonly runway?: boolean } = {},
) {
  const clock = yield* Clock.Clock;
  yield* TestClock.setTime(1_800_000_000_000);
  const names: {
    origin?: string;
    portalOrigin?: string;
    stage?: string;
    subjectId?: string;
    tools?: string[];
    days?: number;
  } = config === "" ? {} : JSON.parse(config);
  const server = gatekeeper(() => clock.currentTimeMillisUnsafe(), names);
  const keys = new Map<string, Redacted.Redacted<string>>();
  // Every private key ever made, including ones the service has since deleted.
  const made: string[] = [];
  const store = { down: false };
  const storage = <A>(use: () => A) =>
    Effect.suspend(() =>
      store.down ? Effect.fail(new RelayEnrollmentError({ reason: "storage" })) : Effect.sync(use),
    );
  const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  const context = yield* Layer.build(
    RelayEnrollment.layer.pipe(
      Layer.provide(RelayPortal.layer),
      Layer.provide([
        ServerSettings.layerTest(
          options.ownPortal !== false
            ? { mcpServers: { gmacko: ownPortalServer(names.portalOrigin) } }
            : {},
        ),
        signedIn,
        MachineKeys.layer.pipe(
          Layer.provide(
            Layer.succeed(MachineKeyStore.MachineKeyStore, {
              get: (kid) => storage(() => Option.fromUndefinedOr(keys.get(kid))),
              set: (kid, key) =>
                storage(() => {
                  keys.set(kid, key);
                  made.push(Redacted.value(key));
                }),
              remove: (kid) => storage(() => void keys.delete(kid)),
            }),
          ),
        ),
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("machine")),
        }),
        ServerSecretStore.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), directory)),
        ),
        Layer.succeed(FetchHttpClient.Fetch, server.fetch),
        FetchHttpClient.layer.pipe(
          Layer.provide(Layer.succeed(FetchHttpClient.Fetch, server.fetch)),
        ),
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: config === "" ? {} : { T3CODE_RELAY_ENROLLMENT: config },
          }),
        ),
      ]),
    ),
  );
  const service = yield* RelayEnrollment.RelayEnrollment.pipe(Effect.provide(context));
  type Action = Exclude<RelayEnrollmentAction["action"], "saveRunway">;
  const act = (action: Action) => service.act({ action });
  const reason = (action: Action) =>
    act(action).pipe(
      Effect.flip,
      Effect.map((error) => error.reason),
    );
  const saveRunway = (directClientId: string, directGrantId: string) =>
    service.act({ action: "saveRunway", directClientId, directGrantId });
  if (options.runway !== false && config !== "") {
    yield* saveRunway("runway-client", "grant").pipe(Effect.ignore);
  }
  return {
    ...server,
    keys,
    made,
    store,
    directory,
    get: service.get,
    grant: service.grant,
    act,
    reason,
    saveRunway,
  };
});

it.layer(Layer.merge(NodeServices.layer, NodeCryptoLayer.layer))("RelayEnrollment", (it) => {
  it.effect.each([
    ["unset", ""],
    ["a production address", JSON.stringify({ ...profile, origin: "https://relay-dummy.gmac.io" })],
    ["a production write", JSON.stringify({ ...production, tools: ["relay_release_request"] })],
    ["no production Portal", JSON.stringify({ ...production, portalOrigin: undefined })],
    [
      "a staging Portal for production",
      JSON.stringify({ ...production, portalOrigin: "https://relay-portal-stg.gmac.io" }),
    ],
    [
      "a staging person for production",
      JSON.stringify({ ...production, subjectId: profile.subjectId }),
    ],
    [
      "a production person for staging",
      JSON.stringify({ ...profile, subjectId: production.subjectId }),
    ],
    [
      "a production Portal for staging",
      JSON.stringify({ ...profile, portalOrigin: production.portalOrigin }),
    ],
    ["a staging address for production", JSON.stringify({ ...production, origin })],
    ["another domain", JSON.stringify({ ...profile, origin: "https://relay-stg.example.com" })],
    ["no policy revision", JSON.stringify({ ...profile, revision: undefined })],
    ["one client for both checks", JSON.stringify({ ...profile, directClientId: "portal-client" })],
  ])("makes and sends nothing with %s", ([, config]) =>
    Effect.gen(function* () {
      const t3 = yield* setup(config);
      expect(yield* t3.get).toBeNull();
      expect(yield* t3.reason("request")).toBe("off");
      expect((yield* Effect.flip(t3.grant)).reason).toBe("off");
      expect([t3.made.length, t3.messages.length]).toEqual([0, 0]);
    }),
  );

  it.effect("enrolls for production with its own key, for reading only", () =>
    Effect.gen(function* () {
      const t3 = yield* setup(JSON.stringify(production));
      yield* t3.act("request");
      t3.approve();
      expect(yield* t3.act("refresh")).toMatchObject({
        access: { status: "active" },
        writesOff: "production",
      });
      expect(yield* t3.act("openSession")).toMatchObject({ access: { status: "active" } });
    }),
  );

  it.effect("never lets the private key out of the key store", () =>
    Effect.gen(function* () {
      const seen: unknown[] = [];
      const spans: Tracer.NativeSpan[] = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const logger = Logger.make(({ message, cause }) => {
        seen.push(message, Cause.pretty(cause));
      });
      const fs = yield* FileSystem.FileSystem;
      yield* Effect.gen(function* () {
        const t3 = yield* setup();
        const record = (action: Parameters<typeof t3.act>[0]) =>
          t3.act(action).pipe(
            Effect.exit,
            Effect.tap((exit) =>
              Effect.gen(function* () {
                seen.push(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : exit.value, exit);
                for (const file of yield* fs.readDirectory(t3.directory, { recursive: true })) {
                  const path = `${t3.directory}/${file}`;
                  if ((yield* fs.stat(path)).type === "File") {
                    seen.push(yield* fs.readFileString(path));
                  }
                }
              }),
            ),
          );
        t3.state.loseReply = true;
        yield* record("request");
        t3.state.loseReply = false;
        yield* record("request");
        t3.approve();
        yield* record("refresh");
        yield* record("openSession");
        t3.store.down = true;
        yield* record("refresh");
        t3.store.down = false;
        t3.state.reply = () => t3.refused();
        yield* record("endSession");
        t3.state.reply = undefined;
        yield* TestClock.adjust("25 days");
        yield* record("request");
        t3.approve();
        yield* record("refresh");
        yield* record("revoke");
        seen.push(yield* t3.get, t3.messages);

        expect(t3.made).toHaveLength(2);
        expect(t3.keys.size).toBe(0);
        const everything = [
          ...seen.map((value) => (typeof value === "string" ? value : JSON.stringify(value))),
          ...spans.flatMap((span) => [
            span.name,
            NodeUtil.inspect([span.attributes, span.events, span.status], { depth: 8 }),
          ]),
        ].join("\n");
        expect(everything).toContain("RelayEnrollment.sign");
        // The saved file was searched too.
        expect(everything).toContain('"message":"');
        for (const pem of t3.made) {
          const key = NodeCrypto.createPrivateKey(pem);
          const seed = Buffer.from(key.export({ format: "jwk" }).d!, "base64url");
          const body = pem.split("\n")[1]!;
          for (const form of [
            body,
            seed.toString("base64url"),
            seed.toString("base64").slice(0, 42),
            seed.toString("hex"),
          ]) {
            expect(everything).not.toContain(form);
          }
        }
        expect(everything).not.toContain("PRIVATE KEY");
        // Clients get neither the signed request nor the session ID.
        const replies = JSON.stringify(yield* t3.get);
        for (const hidden of ["session-1", ...t3.messages]) expect(replies).not.toContain(hidden);
      }).pipe(Effect.withTracer(tracer), Effect.provide(Logger.layer([logger])));
    }),
  );

  it.effect(
    "resends one enroll message after a lost reply, even when it was approved meanwhile",
    () =>
      Effect.gen(function* () {
        const t3 = yield* setup();
        t3.state.loseReply = true;
        expect(yield* t3.reason("request")).toBe("offline");
        expect((yield* t3.get)?.request).toMatchObject({
          delivered: false,
          code: codeOf(t3.messages[0]!),
        });
        expect(yield* t3.reason("request")).toBe("offline");
        t3.state.loseReply = false;
        expect((yield* t3.act("request"))?.request).toMatchObject({
          delivered: true,
          codeMatches: true,
        });
        expect(new Set(t3.messages).size).toBe(1);

        t3.approve();
        expect(yield* t3.act("request")).toMatchObject({
          request: null,
          access: { status: "active" },
        });
        expect(t3.made).toHaveLength(1);
        expect(yield* t3.reason("request")).toBe("tooEarly");

        const lost = yield* setup();
        lost.state.loseReply = true;
        yield* lost.reason("request");
        lost.state.loseReply = false;
        lost.approve();
        yield* TestClock.adjust("11 minutes");
        // A message that was only delayed must not cost the machine its approved key.
        lost.state.reply = () => lost.refused(403, "time");
        expect(yield* lost.reason("refresh")).toBe("late");
        expect(lost.keys.size).toBe(1);
        lost.state.reply = undefined;
        expect((yield* lost.act("refresh"))?.access?.status).toBe("active");
      }),
  );

  it.effect("treats declined, expired and revoked as final and asks again with a new key", () =>
    Effect.gen(function* () {
      const t3 = yield* setup();
      for (const status of ["declined", "expired", "revoked"]) {
        yield* t3.act("request");
        t3.latest().status = status;
        expect((yield* t3.act("refresh"))?.request?.status).toBe(status);
        expect(t3.keys.size).toBe(0);
        const sent = t3.messages.length;
        yield* t3.act("refresh");
        expect(t3.messages).toHaveLength(sent);
      }
      yield* t3.act("request");
      expect(new Set(t3.made).size).toBe(4);
      expect(t3.rows.size).toBe(4);
    }),
  );

  it.effect("enrolls only through this machine's own Portal connection", () =>
    Effect.gen(function* () {
      // A linked machine without its own connection still reaches the shared portal.
      const shared = yield* setup(undefined, { ownPortal: false });
      expect(yield* shared.reason("request")).toBe("ownPortal");
      expect([shared.made.length, shared.messages.length]).toEqual([0, 0]);

      const t3 = yield* setup();
      t3.state.ids = () => Response.json({ ...portalIds, signInClientId: "shared-relay-client" });
      expect(yield* t3.reason("request")).toBe("ownPortal");
      for (const [status, expected] of [
        [401, "portalSignIn"],
        [409, "portalConsent"],
        [503, "portalUnavailable"],
      ] as const) {
        t3.state.ids = () => new Response("{}", { status });
        expect(yield* t3.reason("request")).toBe(expected);
      }
      expect([t3.made.length, t3.messages.length]).toEqual([0, 0]);
    }),
  );

  it.effect("asks only with Runway's IDs, copied for the Runway this machine was set up for", () =>
    Effect.gen(function* () {
      const t3 = yield* setup(undefined, { runway: false });
      expect(yield* t3.reason("request")).toBe("noRunwayGrant");
      for (const [clientId, grantId] of [
        ["portal-client", "grant"],
        ["runway-client", "not an ID"],
      ] as const) {
        expect((yield* Effect.flip(t3.saveRunway(clientId, grantId))).reason).toBe(
          "runwayMismatch",
        );
      }
      expect([t3.made.length, t3.messages.length]).toEqual([0, 0]);
      expect((yield* t3.saveRunway("runway-client", "grant"))?.runwayGrantId).toBe("grant");
      expect((yield* t3.act("request"))?.request?.status).toBe("pending");
    }),
  );

  it.effect("never asks for a write tool with a key that could be copied", () =>
    Effect.gen(function* () {
      // "relay_new_tool" stands for any tool this version hasn't reviewed.
      for (const tool of ["relay_release_request", "relay_rollback_request", "relay_new_tool"]) {
        const tools = ["relay_release_plan", tool];
        const t3 = yield* setup(JSON.stringify({ ...profile, tools }));
        expect(yield* t3.reason("request")).toBe("writesOff");
        expect([t3.made.length, t3.messages.length]).toEqual([0, 0]);
        expect((yield* t3.get)?.writesOff).not.toBeNull();
      }
    }),
  );

  it.effect("asks for staging writes with a copyable key only on the one named machine", () =>
    Effect.gen(function* () {
      const tools = ["relay_release_plan", "relay_release_request", "relay_release_reconcile"];
      const named = { ...profile, tools, days: 7, stagingWritesMachineId: "machine" };
      for (const other of [
        { ...named, stagingWritesMachineId: "another-machine" },
        { ...named, stagingWritesMachineId: undefined },
        { ...named, days: 8 },
        { ...named, tools: [...tools, "relay_rollback_request", "relay_call_status"] },
      ]) {
        const t3 = yield* setup(JSON.stringify(other));
        expect(yield* t3.reason("request")).toBe("writesOff");
        expect([t3.made.length, t3.messages.length]).toEqual([0, 0]);
      }
      const live = { ...production, stagingWritesMachineId: "machine", days: 7 };
      expect((yield* (yield* setup(JSON.stringify(live))).get)?.writesOff).toBe("production");
      expect(yield* (yield* setup(JSON.stringify({ ...live, tools }))).reason("request")).toBe(
        "off",
      );

      const t3 = yield* setup(JSON.stringify(named));
      expect(yield* t3.act("request")).toMatchObject({
        request: { status: "pending" },
        writesOff: "stagingRequests",
      });
    }),
  );

  it.effect("warns when Gatekeeper's code differs and never passes that code on", () =>
    Effect.gen(function* () {
      const t3 = yield* setup();
      t3.state.code = "0000-0000";
      const state = yield* t3.act("request");
      expect(state?.request).toMatchObject({
        codeMatches: false,
        code: codeOf(t3.messages[0]!),
      });
    }),
  );

  it.effect("names an unreachable key store, a lost key, a wrong clock and a lost connection", () =>
    Effect.gen(function* () {
      const t3 = yield* setup();
      t3.store.down = true;
      expect(yield* t3.reason("request")).toBe("storage");
      expect(t3.messages).toHaveLength(0);
      t3.store.down = false;
      yield* t3.act("request");
      t3.approve();
      yield* t3.act("refresh");

      const now = yield* Clock.currentTimeMillis;
      const refusedAt = (reason: string | undefined, time?: number) => () =>
        Response.json(
          { status: "refused", ...(reason ? { reason } : {}) },
          {
            status: 403,
            headers:
              time === undefined
                ? {}
                : { date: DateTime.toDateUtc(DateTime.makeUnsafe(time)).toUTCString() },
          },
        );
      for (const [reply, expected] of [
        [refusedAt("time", now - 60_000), "clock"],
        [refusedAt("time", now + 60_000), "clock"],
        [refusedAt("time", now), "late"],
        [refusedAt("time"), "late"],
        [refusedAt("something-new", now - 60_000), "refused"],
        [refusedAt(undefined, now - 60_000), "refused"],
      ] as const) {
        t3.state.reply = reply;
        expect(yield* t3.reason("openSession")).toBe(expected);
      }
      t3.state.reply = () => new Response("{}", { status: 503 });
      expect(yield* t3.reason("openSession")).toBe("unavailable");
      t3.state.reply = () => {
        throw new TypeError("offline");
      };
      expect(yield* t3.reason("openSession")).toBe("offline");
      t3.state.reply = undefined;

      t3.keys.clear();
      expect(yield* t3.reason("refresh")).toBe("keyMissing");
      expect((yield* t3.get)?.access).toMatchObject({ status: "active", keyMissing: true });

      // An ordinary request never claims the key was lost. Only the person's own choice does.
      yield* t3.act("request");
      expect(t3.latest().lostKey).toBeUndefined();
      yield* t3.act("cancel");
      const replacing = yield* t3.act("replaceKey");
      expect(t3.latest()).toMatchObject({ lostKey: true, replaces: undefined });
      expect(replacing).toMatchObject({
        request: { kind: "lostKey" },
        access: { status: "active", keyMissing: true },
      });
      t3.approve();
      expect(yield* t3.act("refresh")).toMatchObject({
        request: null,
        access: { status: "active", keyMissing: false },
      });
      const made = t3.made.length;
      yield* t3.act("replaceKey");
      expect(t3.made).toHaveLength(made);
    }),
  );
});

it.effect(
  "keeps the key off the command line on Linux and fails when Secret Service is missing",
  () =>
    Effect.gen(function* () {
      const runs: ProcessRunner.ProcessRunInput[] = [];
      let stderr = "";
      let stored = "";
      const store = yield* MachineKeyStore.MachineKeyStore.pipe(
        Effect.provide(
          MachineKeyStore.layer.pipe(
            Layer.provide([
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(ProcessRunner.ProcessRunner, {
                run: (input) =>
                  Effect.sync(() => {
                    runs.push(input);
                    if (input.args[0] === "store" && stderr === "") stored = input.stdin ?? "";
                    const stdout = input.args[0] === "lookup" && stderr === "" ? stored : "";
                    const ok = stderr === "" && (input.args[0] === "store" || stdout !== "");
                    return {
                      stdout,
                      stderr,
                      code: ChildProcessSpawner.ExitCode(ok ? 0 : 1),
                      timedOut: false,
                      stdoutTruncated: false,
                      stderrTruncated: false,
                      stdoutInvalidUtf8: false,
                      stderrInvalidUtf8: false,
                    };
                  }),
              }),
            ]),
          ),
        ),
      );
      expect(Option.isNone(yield* store.get("kid"))).toBe(true);
      yield* store.set("kid", Redacted.make("dummy-key"));
      expect(Redacted.value(Option.getOrThrow(yield* store.get("kid")))).toBe("dummy-key");
      expect(JSON.stringify(runs.map(({ command, args }) => [command, args]))).not.toContain(
        "dummy-key",
      );
      stderr = "secret-tool: Cannot autolaunch D-Bus";
      const failures = [
        yield* Effect.flip(store.get("kid")),
        yield* Effect.flip(store.set("kid", Redacted.make("dummy-key"))),
      ];
      expect(failures.map((error) => error.reason)).toEqual(["storage", "storage"]);
    }),
);

it("names a key by its stage and algorithm, as Gatekeeper's test vectors do", () => {
  for (const { keys, stage } of [
    { ...stagingVectors, stage: "staging" },
    { ...productionVectors, stage: "production" },
  ] as const)
    for (const { algorithm, publicKey, kid } of keys) {
      expect(
        NodeCrypto.createHash("sha256")
          .update(
            MachineKeys.machineKeyIdInput(
              stage,
              algorithm as MachineKeys.MachineKeyAlgorithm,
              publicKey,
            ),
          )
          .digest("hex"),
      ).toBe(kid);
    }
});

it("can't reach a real address, even when a layer is missing", async () => {
  // oxlint-disable-next-line effecttsgo/global-fetch -- this is the fallback the guard replaces.
  await expect(fetch("https://relay-portal-stg.gmac.io/relay/enrollment-ids")).rejects.toThrow(
    "tried to reach relay-portal-stg.gmac.io",
  );
});
