import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { UserFacingError } from "alchemy/UserFacingError";
import * as Config from "effect/Config";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { admitLegacyRelease } from "./legacyRelayIntent.ts";
import { relayStageSlug } from "./deploymentConfig.ts";

// Fingerprint the account resolved by the provider. A domain override must not
// let the same prod stack update the live Worker under a different hostname.
const productionAccount = "29d4ed56ca230e900e822109d233ef00101a5283a5a33301ce8f71d49d0f00f8";
const releaseArgs = ["deploy", "--stage", "prod", "--no-input", "--include", "Api", "--yes"];

class RelayReleaseRequired extends Schema.TaggedError<RelayReleaseRequired>()(
  "RelayReleaseRequired",
  { cause: Schema.optional(Schema.Unknown) },
) {
  readonly [UserFacingError] = true;
  override get message() {
    return "GMACKO production requires deployment receipts. Legacy uploads are disabled. Use alchemy plan for a read-only preview.";
  }
}

// Alchemy exposes both plan and deploy as the planning phase inside a stack.
// Only accept an unambiguous dry run. A later negation or "--" is unsafe.
function readOnly(args: ReadonlyArray<string>): boolean {
  const [command, action] = args;
  if (command === "plan" || command === "logs") return true;
  if (command === "state") return action === "read" || action === "list" || action === "logs";
  if (command !== "deploy" || args.includes("--")) return false;
  const flags = args.filter((arg) => arg.includes("dry-run"));
  if (flags.length !== 1) return false;
  return flags[0] === "--dry-run=true" || args.at(-1) === "--dry-run";
}

const isProductionAccount = Effect.gen(function* () {
  const { accountId } = yield* Cloudflare.CloudflareEnvironment.current;
  const digest = yield* Digest.Digest;
  const fingerprint = yield* digest.digestHex(
    Digest.sha256,
    new TextEncoder().encode(accountId.toLowerCase()),
  );
  return fingerprint === productionAccount;
});

export const requireRelayRelease = Effect.fn("relay.requireRelease")(function* (
  stage: string,
  entrypoint: string,
  accountMatches: typeof isProductionAccount = isProductionAccount,
) {
  const args = (yield* HostProcess.Arguments).slice(2);
  if (readOnly(args)) return;
  // Profile setup builds provider layers before credentials are available.
  if (stage === "placeholder" && (args[0] === "profile" || args[0] === "provider")) return;

  const domain = (yield* Config.String("RELAY_DOMAIN").pipe(Config.withDefault("")))
    .trim()
    .toLowerCase()
    .replace(/\.+$/u, "");
  const prod = relayStageSlug(stage) === "prod";
  const protectedName = domain === "relay.gmac.io" || domain === "relay.blder.bot";
  if (!prod && !protectedName) return;
  const production = yield* accountMatches;
  if (!production && !protectedName) return;

  if (
    stage !== "prod" ||
    domain !== "relay.gmac.io" ||
    !production ||
    args.length !== releaseArgs.length ||
    !releaseArgs.every((arg, i) => args[i] === arg)
  ) {
    return yield* new RelayReleaseRequired({});
  }
  // Only the wrapper's own child, in its private staging directory, can
  // consume this permit. Removing it before planning makes it single-use.
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pending = path.join(
    yield* fs.realPath(yield* HostProcess.HomeDirectory),
    ".local/state/t3code/gmackonnect-relay.json",
  );
  const staging = path.join(pending + ".lock", String(process.ppid));
  if ((yield* fs.realPath(entrypoint)) !== path.join(staging, "infra/relay/alchemy.run.ts")) {
    return yield* new RelayReleaseRequired({});
  }
  yield* admitLegacyRelease(pending, path.join(staging, "permit")).pipe(
    Effect.mapError((cause) => new RelayReleaseRequired({ cause: Redacted.make(cause) })),
  );
});
