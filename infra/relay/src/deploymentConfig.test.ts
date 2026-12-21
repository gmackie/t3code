import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect, it } from "vite-plus/test";

import { isManagedEndpointHostname, relayCreatesEdgeWildcardDns } from "./deploymentConfig.ts";
import { requireRelayRelease } from "./gmackoRelease.ts";

it("skips the zone wildcard when the operator already has that name", () => {
  expect(relayCreatesEdgeWildcardDns("prod", true)).toBe(true);
  expect(relayCreatesEdgeWildcardDns("prod", false)).toBe(false);
  expect(relayCreatesEdgeWildcardDns("dev_julius", true)).toBe(false);
});

describe("managed endpoint names", () => {
  it("rejects hostnames outside the relay zone", () => {
    expect(isManagedEndpointHostname("internal.example.net", "example.com")).toBe(false);
    expect(isManagedEndpointHostname("example.com.attacker.test", "example.com")).toBe(false);
    expect(isManagedEndpointHostname("dev-julius.example.com.", "example.com")).toBe(false);
  });
});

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
    yield* Effect.flip(check([...release, "--dry-run", "false"]));
    yield* Effect.flip(check(release));
    yield* fs.writeFileString(permit, "");
    const checkout = path.join(home, "alchemy.run.ts");
    yield* fs.writeFileString(checkout, "");
    yield* Effect.flip(check(release, "prod", "relay.gmac.io", true, checkout));
    yield* Effect.flip(check([...release, "--force"]));
    yield* check(release);
    yield* Effect.flip(check(release));
  }).pipe(
    Effect.scoped,
    Effect.provide([NodeServices.layer, Digest.layerWebCrypto]),
    Effect.runPromise,
  ));
