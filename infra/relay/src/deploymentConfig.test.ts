import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  managedIngressHostnames,
  isManagedEndpointHostname,
  relayCreatesEdgeWildcardDns,
} from "./deploymentConfig.ts";
import { requireRelayRelease } from "./gmackoRelease.ts";

it("skips the zone wildcard when the operator already has that name", () => {
  expect(relayCreatesEdgeWildcardDns("prod", true)).toBe(true);
  expect(relayCreatesEdgeWildcardDns("prod", false)).toBe(false);
  expect(relayCreatesEdgeWildcardDns("dev_julius", true)).toBe(false);
});

describe("managed endpoint names", () => {
  it("keeps both exact tunnel names across origin repair and zone cutover", () => {
    const old = "prod-0123456789abcdef.gmacko.com";
    const current = "prod-0123456789abcdef.blder.bot";
    const names = (host: string, stage = "prod") =>
      managedIngressHostnames(host, stage, "https://relay.gmac.io");
    expect(names(old)).toEqual([old, current]);
    expect(names(current)).toEqual([current, old]);
    expect(names(old, "preview")).toEqual([old]);
    expect(managedIngressHostnames(old, "prod", "https://relay.example.org")).toEqual([old]);
    for (const host of [old + ".example", "other." + old, "prod-bad.gmacko.com"]) {
      expect(names(host)).toEqual([host]);
    }
  });

  it("rejects hostnames outside the relay zone", () => {
    expect(isManagedEndpointHostname("internal.example.net", "example.com")).toBe(false);
    expect(isManagedEndpointHostname("example.com.attacker.test", "example.com")).toBe(false);
    expect(isManagedEndpointHostname("dev-julius.example.com.", "example.com")).toBe(false);
  });
});

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

it("requires a single-use receipt permit for the exact production upload", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const lock = path.join(home, ".local/state/t3code/gmackonnect-relay.json.lock");
    const staged = path.join(lock, String(process.ppid));
    const permit = path.join(staged, "permit");
    const entrypoint = path.join(staged, "infra/relay/alchemy.run.ts");
    yield* fs.makeDirectory(path.dirname(entrypoint), { recursive: true });
    yield* fs.writeFileString(entrypoint, "");
    const release = ["deploy", "--stage", "prod", "--no-input", "--include", "Api", "--yes"];
    const check = (
      args: ReadonlyArray<string>,
      stage = "prod",
      domain = "relay.gmac.io",
      productionAccount = true,
      entry = entrypoint,
    ) =>
      requireRelayRelease(stage, entry, Effect.succeed(productionAccount)).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Arguments, ["node", "alchemy", ...args]),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ RELAY_DOMAIN: domain }),
        ),
      );

    yield* check(["plan", "--stage", "prod"]);
    yield* check(["state", "read"]);
    yield* check(["profile", "edit"], "placeholder");
    yield* check(["provider", "check-env"], "placeholder");
    yield* Effect.flip(check(["deploy"], "placeholder"));
    yield* check([...release, "--dry-run"]);
    yield* check(["deploy"], "pr-12", "");
    yield* check(["deploy"], "prod", "relay.example.org", false);
    yield* Effect.flip(check(["deploy", "--force"], "prod", "relay.example.org"));
    yield* Effect.flip(check(["deploy"], "pr-12", "RELAY.GMAC.IO."));
    yield* Effect.flip(check(["deploy"], "pr-12", "RELAY.BLDER.BOT."));
    yield* Effect.flip(check(release, "prod", "relay.blder.bot", false));
    yield* Effect.flip(check([...release, "--dry-run", "false"]));
    yield* Effect.flip(check(release));
    yield* fs.writeFileString(permit, "");
    const checkout = path.join(home, "alchemy.run.ts");
    yield* fs.writeFileString(checkout, "");
    yield* Effect.flip(check(release, "prod", "relay.gmac.io", true, checkout));
    yield* Effect.flip(check([...release, "--force"]));
    yield* Effect.flip(check(release));
    const intent = {
      operationId: "66666666-6666-4666-8666-666666666666",
      targetId: "bba5e326-6222-4e52-877d-f4def3ef9874",
      commit: "a".repeat(40),
      predecessor: {
        workerName: "worker",
        accountId: "account",
        deploymentId: "11111111-1111-4111-8111-111111111111",
        versionId: "22222222-2222-4222-8222-222222222222",
      },
      changes: [{ id: "33333333-3333-4333-8333-333333333333", headSha: "a".repeat(40) }],
    };
    const pending = path.join(home, ".local/state/t3code/gmackonnect-relay.json");
    const encoded = yield* encode(intent);
    yield* fs.writeFileString(permit, encoded);
    yield* fs.writeFileString(pending, "outstanding receipt");
    yield* Effect.flip(check(release));
    yield* fs.remove(pending);
    yield* check(release);
    expect(yield* fs.readFileString(pending + ".intent")).toBe(encoded);
    expect(yield* fs.exists(permit)).toBe(false);
    // Losing the transient lock and getting another permit cannot replay an uncertain upload.
    yield* fs.remove(lock, { recursive: true });
    yield* fs.makeDirectory(path.dirname(entrypoint), { recursive: true });
    yield* fs.writeFileString(entrypoint, "");
    yield* fs.writeFileString(permit, encoded);
    yield* Effect.flip(check(release));
    expect(yield* fs.readFileString(pending + ".intent")).toBe(encoded);
  }).pipe(
    Effect.scoped,
    Effect.provide([NodeServices.layer, Digest.layerWebCrypto]),
    Effect.runPromise,
  ));
