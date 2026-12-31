import "./testing/noNetwork.ts";

// oxlint-disable-next-line effecttsgo/node-builtin-import -- checks T3's digests with another implementation.
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type GmackoRelayCallStatus,
  type GmackoReleaseCallInput,
  type GmackoReleaseInput,
  type GmackoReleaseView,
} from "@t3tools/contracts/gmackoRelease";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { decodeProtectedHeader, importJWK, jwtVerify } from "jose";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
// Gatekeeper's published values, mono a8048198caa28359638833c4fce27781f41f6572.
// The production ones are from mono 02220f0de7ee3de7eb4994cefee7447e036aec17.
import productionVectors from "./fixtures/relay-signing-vectors-production.json" with { type: "json" };
import vectors from "./fixtures/relay-signing-vectors.json" with { type: "json" };
import * as MachineKeys from "./MachineKeys.ts";
import * as MachineKeyStore from "./MachineKeyStore.ts";
import * as RelayCalls from "./RelayCalls.ts";
import * as RelayEnrollment from "./RelayEnrollment.ts";
import * as RelayPortal from "./RelayPortal.ts";
import { type RelaySite, relaySite } from "./relaySites.ts";
import { signedIn } from "./testing/signedIn.ts";
import { relayCallIdText, relayRequestText } from "./relayRequest.ts";

const staging = relaySite({
  origin: "https://relay-dummy-stg.gmac.io",
  subjectId: vectors.person,
  tools: [],
})!;
const production = relaySite({
  stage: "production",
  origin: "https://relay-access.gmac.io",
  subjectId: productionVectors.person,
  portalOrigin: "https://relay-dummy.gmac.io",
  tools: [],
})!;
const NOW = 1_800_000_000_000;
const planDigest = `sha256:${"c".repeat(64)}`;
const operationId = `operation:relay-${"1".repeat(64)}:upload:1`;
const rollbackId = `operation:relay-${"2".repeat(64)}:rollback:1` as const;
const mergeSha = "a".repeat(40);
const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const callOf = (tool: string) => {
  const vector = vectors.calls.find((call) => call.tool === tool)!;
  return {
    connection: "runway",
    tool,
    arguments: vector.arguments,
  } as unknown as GmackoReleaseInput;
};
const plan = callOf("relay_release_plan");
const status = callOf("relay_release_status");
const request = callOf("relay_release_request");

it("builds the exact bytes in Gatekeeper's test vectors, whatever order the caller used", () => {
  const { kid, jti, callId } = vectors.callId;
  expect(sha256(relayCallIdText(kid, jti))).toBe(callId);
  expect([vectors.calls.length, productionVectors.calls.length]).toEqual([6, 2]);
  expect(production.audience).toBe(productionVectors.audience);
  for (const [site, { person, gatewayRevision: revision, list, calls }] of [
    [staging, vectors],
    [production, productionVectors],
  ] as const) {
    expect(relayRequestText({ site, form: "portal", person, revision })).toBe(
      `${list.path}\n${list.body}`,
    );
    for (const vector of calls) {
      const call = {
        tool: vector.tool as GmackoReleaseInput["tool"],
        arguments: Object.fromEntries(Object.entries(vector.arguments).toReversed()),
      };
      for (const form of ["portal", "runway"] as const) {
        const text = relayRequestText({ site, form, person, revision, call })!;
        expect(text).toBe(`${vector[form].path}\n${vector[form].body}`);
        expect(sha256(text)).toBe(vector[form].requestDigest);
      }
    }
  }
});

it("builds no production request from staging's values", () => {
  const { person, gatewayRevision: revision, refusals } = productionVectors;
  const made = refusals.map(({ reason, path, body }) => {
    const { subject, context } = JSON.parse(body);
    const text = relayRequestText({
      site: production,
      form: "portal",
      person: subject.id,
      revision: context.gatewayRevision,
      call: { tool: context.tool.replace("runway__", ""), arguments: context.arguments },
    });
    return [
      reason,
      text === undefined ? "nothing" : text === `${path}\n${body}` ? "same" : "other",
    ];
  });
  expect(made).toEqual([
    ["the staging target", "other"],
    ["a staging plan", "nothing"],
    // T3 can't tell whose revision this is, so only Gatekeeper refuses it.
    ["the staging policy revision", "same"],
    // Refused with the setting, before T3 makes a key.
    ["the same person in staging", "same"],
    ["a write tool", "nothing"],
  ]);
  expect([vectors.person, vectors.gatewayRevision]).not.toContain(person);
  expect(revision).not.toBe(vectors.gatewayRevision);
  for (const { tool, arguments: args } of productionVectors.calls) {
    const call = { tool: tool as GmackoReleaseInput["tool"], arguments: args };
    const [there, here] = [staging, production].map((site) =>
      relayRequestText({ site, form: "portal", person, revision, call }),
    );
    expect(there).not.toBe(here);
  }
});

/** The Portal, which sees exactly one request carry signatures. */
function portal(site: RelaySite, publicKey: () => string, now: () => number) {
  const sent: { readonly tool: string; readonly assertions: readonly [string, string] }[] = [];
  const state = {
    signInGrantId: "sign-in-grant",
    runwayGrantId: "runway-grant",
    execution: "planned",
    ahead: 0,
    lose: false,
    down: false,
    decision: "none",
    mergeSha,
    failure: undefined as "refused" | "unknown" | undefined,
    call: {} as Partial<GmackoRelayCallStatus>,
    release: {} as Partial<Record<keyof GmackoReleaseView, unknown>>,
  };
  const used = new Set<unknown>();
  const verify = async (
    assertion: string,
    form: "portal" | "runway",
    tool: string,
    args: Record<string, unknown>,
  ) => {
    expect(assertion.length).toBeLessThanOrEqual(4096);
    const header = decodeProtectedHeader(assertion);
    expect(Object.keys(header).toSorted()).toEqual(["alg", "kid", "typ"]);
    const { payload } = await jwtVerify(
      assertion,
      await importJWK({ kty: "OKP", crv: "Ed25519", x: publicKey() }, "EdDSA"),
      { typ: "relay-call+jwt", currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(now())) },
    );
    const { iat, exp, jti, ...claims } = payload;
    expect(iat! * 1000).toBeLessThanOrEqual(now());
    expect(exp! - iat!).toBeLessThanOrEqual(30);
    expect(used.has(jti)).toBe(false);
    used.add(jti);
    expect(claims).toEqual({
      iss: "machine",
      sub: vectors.person,
      aud: site.audience,
      agentId: "agent",
      sessionId: "session",
      clientId: `${form}-client`,
      grantId: `${form}-grant`,
      requestDigest:
        site.stage === "production" ||
        tool === "relay_call_status" ||
        tool === "relay_release_status"
          ? sha256(
              relayRequestText({
                site,
                form,
                person: vectors.person,
                revision: vectors.gatewayRevision,
                call: { tool: tool as GmackoReleaseInput["tool"], arguments: args },
              })!,
            )
          : vectors.calls.find((call) => call.tool === tool)![form].requestDigest,
    });
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const incoming = new Request(input, init);
    if (incoming.url === `${site.portalOrigin}/relay/enrollment-ids`) {
      return Response.json({
        signInClientId: "own-client",
        signInGrantId: state.signInGrantId,
        portalGrantId: "portal-grant",
        gatewayGrantId: "gateway-grant",
      });
    }
    expect(incoming.url).toBe(`${site.portalOrigin}/mcp`);
    expect(incoming.redirect).toBe("error");
    expect(incoming.headers.get("authorization")).toBe("Bearer portal-token");
    if (state.down) throw new TypeError("offline");
    const message = (await incoming.json()) as {
      id?: number;
      method: string;
      params: {
        protocolVersion: string;
        arguments: { tool: string; arguments: Record<string, unknown> };
      };
    };
    const assertions = ["relay-machine-assertion", "relay-runway-assertion"].map((name) =>
      incoming.headers.get(name),
    );
    const reply = (result: object) => Response.json({ jsonrpc: "2.0", id: message.id, result });
    if (message.method !== "tools/call") {
      expect(assertions).toEqual([null, null]);
      return message.id === undefined
        ? new Response(null, { status: 202 })
        : reply({
            protocolVersion: message.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "portal", version: "1" },
          });
    }
    const { tool, arguments: args } = message.params.arguments;
    await verify(assertions[0]!, "portal", tool, args);
    await verify(assertions[1]!, "runway", tool, args);
    sent.push({ tool, assertions: [assertions[0]!, assertions[1]!] });
    if (state.lose) throw new TypeError("connection lost");
    if (state.failure) {
      return reply({
        content: [{ type: "text", text: "Relay unavailable" }],
        isError: true,
        structuredContent: { outcome: state.failure },
      });
    }
    if (tool === "relay_call_status") {
      return reply({
        content: [],
        structuredContent: {
          ...args,
          outcome: "not-recorded",
          operationId: null,
          observedAt: now() + state.ahead,
          ...state.call,
        },
      });
    }
    if (tool === "relay_rollback_request") {
      return reply({ content: [], structuredContent: { operationId: rollbackId } });
    }
    return reply({
      content: [],
      structuredContent: {
        operationId,
        planDigest,
        mergeSha: state.mergeSha,
        stage: site.stage,
        leg: "upload",
        revision: 1,
        observedAt: now() + state.ahead,
        decision: state.decision,
        execution: state.execution,
        delivery: "pending",
        ...(tool === "relay_release_plan" ? args : {}),
        ...state.release,
      },
    });
  };
  return { fetch, sent, state };
}

// Untraced: a span would record the returned signatures, which the leak test searches spans for.
const setup = Effect.fnUntraced(function* (
  options: {
    readonly signInClientId?: string;
    readonly copyableKey?: boolean;
    readonly rollback?: boolean;
    readonly named?: boolean;
    readonly site?: RelaySite;
  } = {},
) {
  const clock = yield* Clock.Clock;
  yield* TestClock.setTime(NOW);
  let publicKey = "";
  const site = options.site ?? staging;
  const runway = portal(
    site,
    () => publicKey,
    () => clock.currentTimeMillisUnsafe(),
  );
  const stored = new Map<string, Redacted.Redacted<string>>();
  const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  const software = MachineKeys.layer.pipe(
    Layer.provide(
      Layer.succeed(MachineKeyStore.MachineKeyStore, {
        get: (kid) => Effect.sync(() => Option.fromUndefinedOr(stored.get(kid))),
        set: (kid, key) => Effect.sync(() => void stored.set(kid, key)),
        remove: (kid) => Effect.sync(() => void stored.delete(kid)),
      }),
    ),
  );
  // Stands in for the Secure Enclave, which T3 can't use yet.
  const keys = Layer.effect(
    MachineKeys.MachineKeys,
    MachineKeys.MachineKeys.pipe(
      Effect.map((real) =>
        options.copyableKey ? real : { ...real, isHardwareBound: () => Effect.succeed(true) },
      ),
    ),
  ).pipe(Layer.provide(software));
  const key = yield* MachineKeys.MachineKeys.pipe(
    Effect.flatMap((service) => service.create(site.stage)),
    Effect.provide(keys),
  );
  publicKey = key.publicKey;
  const start = Layer.build(
    RelayCalls.layer.pipe(
      Layer.provide(RelayPortal.layer),
      Layer.provide([
        keys,
        Layer.succeed(RelayEnrollment.RelayEnrollment, {
          get: Effect.succeed(null),
          act: () =>
            Effect.sync(() => ({
              machineId: "machine",
              request: null,
              access: null,
              runwayGrantId: runway.state.runwayGrantId,
              writesOff: null,
              checkedAt: null,
            })),
          grant: Effect.succeed({
            site,
            copyableKeyWrites: options.named ? site.copyableKeyWrites : [],
            kid: key.kid,
            machineId: "machine",
            sessionId: "session",
            tools: vectors.calls.map(({ tool }) => tool),
            person: vectors.person,
            agentId: "agent",
            signInGrantId: "sign-in-grant",
            signInClientId: options.signInClientId ?? "own-client",
            portalClientId: "portal-client",
            portalGrantId: "portal-grant",
            directClientId: "runway-client",
            directGrantId: "runway-grant",
            revision: vectors.gatewayRevision,
          }),
        }),
        ServerSettings.layerTest({
          mcpServers: {
            gmacko: {
              enabled: true,
              transport: {
                type: "http",
                url: `${site.portalOrigin}/mcp`,
                headers: [],
                auth: { type: "oauth", scopes: ["portal:read", "portal:call"] },
              },
            },
          },
        }),
        signedIn,
        ServerSecretStore.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), directory)),
        ),
        Layer.succeed(FetchHttpClient.Fetch, runway.fetch),
      ]),
    ),
  ).pipe(
    Effect.provideService(RelayEnrollment.RollbackEnabled, options.rollback === true),
    Effect.flatMap((context) => RelayCalls.RelayCalls.pipe(Effect.provide(context))),
    Effect.map(({ run }) => ({
      run,
      reason: (input: GmackoReleaseCallInput) =>
        run(input).pipe(
          Effect.flip,
          Effect.map((error) => error.reason),
        ),
      /** What a person's click sends. */
      confirm: Effect.fnUntraced(function* (call: GmackoReleaseInput) {
        const prepared = yield* run({ action: "prepare", call });
        if (prepared.kind !== "confirm") return yield* Effect.die("nothing to confirm");
        return { action: "confirm", id: prepared.confirmation.id } as const;
      }),
    })),
  );
  return { ...runway, ...(yield* start), restart: start, directory, kid: key.kid };
});

it.layer(Layer.merge(NodeServices.layer, NodeCryptoLayer.layer))("RelayCalls", (it) => {
  it.effect("signs both forms of a call and sends a write once, after a person confirms it", () =>
    Effect.gen(function* () {
      const t3 = yield* setup();
      expect(yield* t3.reason({ action: "prepare", call: request })).toBe("planFirst");
      expect(yield* t3.run({ action: "read", call: plan })).toMatchObject({ canRequest: true });
      yield* t3.run({ action: "read", call: status });
      expect(yield* t3.reason({ action: "read", call: request })).toBe("confirmAgain");
      expect(yield* t3.reason({ action: "confirm", id: "made-up" })).toBe("confirmAgain");

      const prepared = yield* t3.run({ action: "prepare", call: request });
      expect(prepared).toMatchObject({
        confirmation: {
          tool: "relay_release_request",
          values: [
            { name: "planDigest", value: planDigest },
            { name: "leg", value: "upload" },
          ],
          operationId,
          mergeSha,
          machineId: "machine",
          revision: vectors.gatewayRevision,
        },
      });
      expect(t3.sent.map(({ tool }) => tool)).toEqual([
        "relay_release_plan",
        "relay_release_status",
      ]);

      const late = yield* t3.confirm(request);
      yield* TestClock.adjust("2 minutes");
      expect(yield* t3.reason(late)).toBe("confirmAgain");

      t3.state.decision = "pending";
      const click = yield* t3.confirm(request);
      const both = yield* Effect.all([t3.run(click), Effect.flip(t3.run(click))], {
        concurrency: "unbounded",
      });
      expect(both).toMatchObject([{ kind: "release" }, { reason: "confirmAgain" }]);
      yield* t3.run(yield* t3.confirm(callOf("relay_release_reconcile")));
      expect(t3.sent.map(({ tool }) => tool).slice(2)).toEqual([
        "relay_release_request",
        "relay_release_reconcile",
      ]);
      expect(yield* t3.reason({ action: "prepare", call: callOf("relay_rollback_request") })).toBe(
        "rollbackOff",
      );
      expect(yield* t3.reason({ action: "read", call: callOf("relay_call_status") })).toBe(
        "rollbackOff",
      );
    }),
  );

  it.effect("says why calls are refused only when this machine can tell", () =>
    Effect.gen(function* () {
      const t3 = yield* setup();
      t3.state.failure = "refused";
      expect(yield* t3.reason({ action: "read", call: plan })).toBe("callRefused");
      // A person saved the ID Runway made when it was connected again.
      t3.state.runwayGrantId = "newer-grant";
      expect(yield* t3.reason({ action: "read", call: plan })).toBe("runwayChanged");
      t3.state.failure = "unknown";
      expect(yield* t3.reason({ action: "read", call: plan })).toBe("portalUnavailable");
      t3.state.failure = "refused";
      t3.state.signInGrantId = "newer-grant";
      expect(yield* t3.reason({ action: "read", call: plan })).toBe("signInChanged");
    }),
  );

  it.effect("finds a lost rollback by its own signature, once rollback is switched on", () =>
    Effect.gen(function* () {
      const t3 = yield* setup({ rollback: true });
      const rollback = callOf("relay_rollback_request");
      const lose = Effect.fnUntraced(function* () {
        const click = yield* t3.confirm(rollback);
        t3.state.lose = true;
        const lost = yield* t3.run(click);
        t3.state.lose = false;
        expect(lost).toMatchObject({ kind: "unknown", operationId: null });
        expect(yield* t3.reason({ action: "prepare", call: rollback })).toBe("alreadySent");
        const callId = lost.kind === "unknown" ? lost.callId : "";
        return {
          connection: "runway",
          tool: "relay_call_status",
          arguments: { callId },
        } satisfies GmackoReleaseInput;
      });

      // Not recorded yet means little: the Portal could still deliver it.
      const first = yield* lose();
      expect(yield* t3.run({ action: "read", call: first })).toMatchObject({
        call: { outcome: "not-recorded" },
        nothingRequested: false,
      });
      expect(yield* t3.reason({ action: "prepare", call: rollback })).toBe("alreadySent");
      yield* TestClock.adjust("1 minute");
      expect(yield* t3.run({ action: "read", call: first })).toMatchObject({
        nothingRequested: true,
      });

      const second = yield* lose();
      yield* TestClock.adjust("1 minute");
      t3.state.call = { outcome: "failed" };
      expect(yield* t3.run({ action: "read", call: second })).toMatchObject({
        nothingRequested: true,
      });

      const third = yield* lose();
      yield* TestClock.adjust("1 minute");
      // Runway saved it but hasn't named the operation, so it stays blocked.
      t3.state.call = { outcome: "recorded" };
      expect(yield* t3.run({ action: "read", call: third })).toMatchObject({
        nothingRequested: false,
      });
      expect(yield* t3.reason({ action: "prepare", call: rollback })).toBe("alreadySent");
      // Another call's answer, and an operation that isn't a rollback, are not answers.
      for (const call of [
        { callId: "e".repeat(64) },
        { outcome: "recorded", operationId },
        { outcome: "failed", operationId: rollbackId },
      ] as const) {
        t3.state.call = call;
        expect(yield* t3.reason({ action: "read", call: third })).toBe("portalUnavailable");
      }
      t3.state.call = { outcome: "recorded", operationId: rollbackId };
      expect(yield* t3.run({ action: "read", call: third })).toMatchObject({
        call: { operationId: rollbackId },
        nothingRequested: false,
      });
      expect(yield* t3.confirm(rollback)).toMatchObject({ action: "confirm" });
    }),
  );

  it.effect("accepts a version to restore only where the contract allows one", () =>
    Effect.gen(function* () {
      const t3 = yield* setup();
      const ids = { deploymentId: "deployment-1", versionId: "version-1" };
      const read = (leg: "upload" | "promote" | "rollback", fields: typeof t3.state.release) => {
        const id = `operation:relay-${"3".repeat(64)}:${leg}:1`;
        t3.state.release = { operationId: id, leg, ...fields };
        return {
          action: "read",
          call: {
            connection: "runway",
            tool: "relay_release_status",
            arguments: { operationId: id },
          },
        } as const;
      };
      for (const [leg, fields] of [
        ["promote", { execution: "healthy", ...ids }],
        ["promote", { execution: "healthy" }],
        ["rollback", { execution: "healthy", compatible: true, ...ids }],
        ["rollback", { compatible: true }],
        ["rollback", {}],
      ] as const) {
        expect(yield* t3.run(read(leg, fields))).toMatchObject({ release: { leg, ...fields } });
      }
      for (const [leg, fields] of [
        ["promote", { execution: "healthy", deploymentId: "deployment-1" }],
        ["promote", { execution: "healthy", versionId: "version-1" }],
        ["promote", { execution: "pending", ...ids }],
        ["upload", { execution: "healthy", ...ids }],
        ["promote", { compatible: true }],
        ["rollback", { compatible: false }],
      ] as const) {
        expect(yield* t3.reason(read(leg, fields))).toBe("portalUnavailable");
      }
    }),
  );

  it.effect("never signs a write with a key that could be copied, whatever was approved", () =>
    Effect.gen(function* () {
      const t3 = yield* setup({ copyableKey: true });
      expect(yield* t3.run({ action: "read", call: plan })).toMatchObject({ canRequest: false });
      yield* t3.run({ action: "read", call: status });
      for (const tool of ["relay_release_request", "relay_release_reconcile"]) {
        expect(yield* t3.reason({ action: "prepare", call: callOf(tool) })).toBe("writesOff");
      }
      expect(t3.sent.map(({ tool }) => tool)).toEqual([
        "relay_release_plan",
        "relay_release_status",
      ]);
    }),
  );

  it.effect("lets the one named machine request staging releases with a copyable key", () =>
    Effect.gen(function* () {
      const t3 = yield* setup({ copyableKey: true, named: true, rollback: true });
      expect(yield* t3.run({ action: "read", call: plan })).toMatchObject({ canRequest: true });
      t3.state.decision = "pending";
      for (const tool of ["relay_release_request", "relay_release_reconcile"]) {
        expect(yield* t3.run(yield* t3.confirm(callOf(tool)))).toMatchObject({ kind: "release" });
      }
      const sent = t3.sent.length;
      expect(yield* t3.reason({ action: "prepare", call: callOf("relay_rollback_request") })).toBe(
        "writesOff",
      );
      const live = yield* setup({ copyableKey: true, named: true, site: production });
      for (const tool of ["relay_release_request", "relay_release_reconcile"]) {
        expect(yield* live.reason({ action: "prepare", call: callOf(tool) })).toBe("notAllowed");
      }
      expect([t3.sent.length, live.sent.length]).toEqual([sent, 0]);
    }),
  );

  it.effect("can't make a production write, with a protected key and every tool approved", () =>
    Effect.gen(function* () {
      const t3 = yield* setup({ site: production, rollback: true });
      expect(yield* t3.run({ action: "lookup", mergeSha })).toMatchObject({
        release: { stage: "production" },
        canRequest: false,
      });
      yield* t3.run({ action: "read", call: status });
      const reads = ["relay_release_plan", "relay_release_status"];
      expect(t3.sent.map(({ tool }) => tool)).toEqual(reads);
      for (const { tool } of vectors.calls) {
        if (reads.includes(tool)) continue;
        const call = callOf(tool);
        for (const action of ["prepare", "read"] as const) {
          expect(["notAllowed", "confirmAgain"]).toContain(yield* t3.reason({ action, call }));
        }
        const { person, gatewayRevision: revision } = vectors;
        for (const form of ["portal", "runway"] as const) {
          expect(relayRequestText({ site: production, form, person, revision, call })).toBe(
            undefined,
          );
        }
      }
      // A call or a reply for the other stage.
      expect(yield* t3.reason({ action: "read", call: plan })).toBe("notAllowed");
      expect(t3.sent.map(({ tool }) => tool)).toEqual(reads);
      t3.state.release = { stage: "staging" };
      expect(yield* t3.reason({ action: "lookup", mergeSha })).toBe("portalUnavailable");
    }),
  );

  it.effect("never signs a body Gatekeeper lists as refused", () =>
    Effect.gen(function* () {
      const t3 = yield* setup();
      expect(vectors.refusals).toHaveLength(13);
      const turnedAway: string[] = [];
      for (const { reason, body } of vectors.refusals) {
        yield* t3.run({ action: "read", call: plan });
        // Ask for the same tool and values. T3 supplies everything else itself.
        const { tool, arguments: args } = JSON.parse(body).context;
        const call = { connection: "runway", tool: tool.replace("runway__", ""), arguments: args };
        const asked = yield* Effect.exit(
          t3.run({ action: "prepare", call: call as GmackoReleaseInput }),
        );
        if (asked._tag === "Failure") turnedAway.push(reason);
        else if (asked.value.kind === "confirm") {
          // This test's Portal accepts only the digests of the allowed vectors.
          yield* t3.run({ action: "confirm", id: asked.value.confirmation.id });
        }
      }
      expect(turnedAway).toEqual([
        "an extra argument",
        "a missing argument",
        "a plan digest without its prefix",
        "a call ID in capitals",
      ]);
      expect(t3.sent).toHaveLength(13 + 9);
    }),
  );

  it.effect("asks for one review of a release, however many clients still show its plan", () =>
    Effect.gen(function* () {
      const t3 = yield* setup();
      const requests = () => t3.sent.filter(({ tool }) => tool === "relay_release_request").length;
      yield* t3.run({ action: "read", call: plan });
      const [first, second] = [yield* t3.confirm(request), yield* t3.confirm(request)];
      t3.state.decision = "pending";
      expect(yield* t3.run(first)).toMatchObject({ release: { decision: "pending" } });
      expect(yield* t3.reason(second)).toBe("alreadyRequested");
      expect(yield* t3.reason({ action: "prepare", call: request })).toBe("alreadyRequested");
      // A plan read that Runway answered before the request, and that arrives after it.
      t3.state.decision = "none";
      expect(yield* t3.run({ action: "read", call: plan })).toMatchObject({ canRequest: false });
      expect(yield* t3.reason({ action: "prepare", call: request })).toBe("alreadyRequested");
      expect(requests()).toBe(1);

      // Asked for elsewhere, and seen here only by checking its status.
      const other = yield* setup();
      yield* other.run({ action: "read", call: plan });
      const click = yield* other.confirm(request);
      other.state.decision = "approved";
      yield* other.run({ action: "read", call: status });
      expect(yield* other.reason(click)).toBe("alreadyRequested");
      expect(other.sent.map(({ tool }) => tool)).not.toContain("relay_release_request");
    }),
  );

  it.effect(
    "keeps a write unknown after a lost reply, across a restart, and never resends it",
    () =>
      Effect.gen(function* () {
        const t3 = yield* setup();
        yield* t3.run({ action: "read", call: plan });
        const [first, second] = [yield* t3.confirm(request), yield* t3.confirm(request)];
        t3.state.lose = true;
        const lost = yield* t3.run(first);
        // The saved ID is the hash of the one Runway signature that was sent.
        const { jti } = JSON.parse(
          Buffer.from(t3.sent.at(-1)!.assertions[1].split(".")[1]!, "base64url").toString(),
        );
        expect(lost).toEqual({
          kind: "unknown",
          operationId,
          callId: sha256(JSON.stringify([t3.kid, jti])),
        });
        expect(yield* t3.reason(second)).toBe("alreadySent");
        t3.state.lose = false;

        const again = yield* t3.restart;
        const unknown = { unanswered: true, nothingRequested: false, canRequest: false };
        const expiresAt = NOW + 25_000;
        // Before the signature expires by Runway's clock, the Portal could still deliver it.
        t3.state.ahead = expiresAt - NOW;
        expect(yield* again.run({ action: "read", call: status })).toMatchObject(unknown);
        yield* TestClock.adjust("1 minute");
        // Late by this machine's clock, but not by Runway's.
        t3.state.ahead = expiresAt - (NOW + 60_000);
        expect(yield* again.run({ action: "read", call: status })).toMatchObject(unknown);
        t3.state.ahead = 0;
        // A plan is not a status, and a release that moved on without a decision proves nothing.
        expect(yield* again.run({ action: "read", call: plan })).toMatchObject(unknown);
        t3.state.execution = "pending";
        expect(yield* again.run({ action: "read", call: status })).toMatchObject(unknown);
        expect(yield* again.reason({ action: "prepare", call: request })).toBe("alreadySent");
        t3.state.execution = "planned";
        expect(yield* again.run({ action: "read", call: status })).toMatchObject({
          unanswered: false,
          nothingRequested: true,
        });
        // Only now may a person send a new one.
        expect(yield* again.run({ action: "read", call: plan })).toMatchObject({
          canRequest: true,
        });
        expect(yield* again.confirm(request)).toMatchObject({ action: "confirm" });
        expect(t3.sent.filter(({ tool }) => tool === "relay_release_request")).toHaveLength(1);

        // A Portal that is down before the request leaves is not a lost reply.
        t3.state.decision = "none";
        const click = yield* again.confirm(callOf("relay_release_reconcile"));
        t3.state.down = true;
        expect(yield* again.reason(click)).toBe("portalUnavailable");
        t3.state.down = false;
        yield* again.confirm(callOf("relay_release_reconcile"));
        // A refusal the Portal reports is only its word, so the write stays unknown and blocked.
        t3.state.failure = "refused";
        const reconcile = callOf("relay_release_reconcile");
        expect(yield* again.run(yield* again.confirm(reconcile))).toMatchObject({
          kind: "unknown",
          operationId,
        });
        expect(yield* again.reason({ action: "prepare", call: reconcile })).toBe("alreadySent");
        // For a read, an unconfirmed answer is not a refusal.
        t3.state.failure = "unknown";
        expect(yield* again.reason({ action: "read", call: status })).toBe("portalUnavailable");
      }),
  );

  it.effect("accepts a reply that looks early only within the clock drift a signature allows", () =>
    Effect.gen(function* () {
      const t3 = yield* setup();
      t3.state.ahead = 20_000;
      expect(yield* t3.run({ action: "read", call: plan })).toMatchObject({ kind: "release" });
      t3.state.ahead = 60_000;
      expect(yield* t3.reason({ action: "read", call: plan })).toBe("portalUnavailable");
    }),
  );

  it.effect("refuses to sign once the machine's own Portal sign-in is another client", () =>
    Effect.gen(function* () {
      const t3 = yield* setup({ signInClientId: "earlier-client" });
      expect(yield* t3.reason({ action: "read", call: plan })).toBe("ownPortal");
      expect(t3.sent).toEqual([]);
    }),
  );

  it.effect("never stores, logs, traces or returns a signature", () =>
    Effect.gen(function* () {
      const seen: unknown[] = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          seen.push(span);
          return span;
        },
      });
      const logger = Logger.make(({ message, cause }) => {
        seen.push(message, Cause.pretty(cause));
      });
      const fs = yield* FileSystem.FileSystem;
      yield* Effect.gen(function* () {
        const t3 = yield* setup();
        const files = Effect.gen(function* () {
          for (const file of yield* fs.readDirectory(t3.directory, { recursive: true })) {
            const path = `${t3.directory}/${file}`;
            if ((yield* fs.stat(path)).type === "File") seen.push(yield* fs.readFileString(path));
          }
        });
        seen.push(yield* t3.run({ action: "read", call: plan }));
        t3.state.lose = true;
        seen.push(yield* t3.run(yield* t3.confirm(request)));
        yield* files;
        seen.push(yield* Effect.exit(t3.run({ action: "read", call: status })));
        const everything = seen
          .map((value) =>
            typeof value === "string"
              ? value
              : NodeUtil.inspect(
                  value instanceof Tracer.NativeSpan
                    ? [value.name, value.attributes, value.events, value.status]
                    : value,
                  { depth: 8 },
                ),
          )
          .join("\n");
        expect(everything).toContain("RelayCalls.send");
        expect(everything).toContain('"expiresAt"');
        expect(t3.sent).toHaveLength(3);
        for (const { assertions } of t3.sent) {
          for (const assertion of assertions) {
            expect(everything).not.toContain(assertion.split(".")[2]);
          }
        }
      }).pipe(Effect.withTracer(tracer), Effect.provide(Logger.layer([logger])));
    }),
  );
});
