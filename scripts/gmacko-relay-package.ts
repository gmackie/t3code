#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { RELAY_API_SETTINGS } from "../infra/relay/src/deploymentConfig.ts";

class PackageError extends Schema.TaggedError<PackageError>()("RelayPackageError", {
  message: Schema.String,
}) {}
const refuse = (message: string) => new PackageError({ message });

// The Cloudflare MCP server rejects requests over 4,194,304 bytes, and Llavero sends the
// module as base64, which is a third larger. The rest is headroom for the request around it.
const MAX_WORKER_BYTES = 3_100_000;

export const configuration = {
  schema: "gmacko-relay.configuration.v1",
  ...RELAY_API_SETTINGS,
  // On every relay. A setting the Worker reads through Alchemy is a secret, even APNS_ENABLED.
  requiredBindings: {
    CF_VERSION_METADATA: "version_metadata",
    ALCHEMY_PHASE: "plain_text",
    ALCHEMY_STAGE: "plain_text",
    ALCHEMY_STACK_NAME: "plain_text",
    ALCHEMY_WORKER_NAME: "plain_text",
    ALCHEMY_CLOUDFLARE_ACCOUNT_ID: "plain_text",
    RelayHyperdrive: "hyperdrive",
    RelayEdge: "service",
    HookInboxObject: "durable_object_namespace",
    HistoryMirrorObject: "durable_object_namespace",
    RelayApnsDeliveryQueue: "queue",
    RelayFcmDeliveryQueue: "queue",
    RelayTunnelReleaseQueue: "queue",
    MobileSourceMapsBucket: "r2_bucket",
    HistoryArchive: "r2_bucket",
    ACCOUNT_EMAIL: "send_email",
    HOOK_RATE_LIMIT: "ratelimit",
    HOOK_ENDPOINT_RATE_LIMIT: "ratelimit",
    MOBILE_TELEMETRY_RATE_LIMIT: "ratelimit",
    HOST_REQUEST_CREATE_RATE_LIMIT: "ratelimit",
    CONNECT_PROOF_RATE_LIMIT: "ratelimit",
    AGENT_ACTIVITY_PUBLISH_RATE_LIMIT: "ratelimit",
    RELAY_API_ZONE_NAME: "secret_text",
    RELAY_TUNNEL_ZONE_NAME: "secret_text",
    PortalGrantKey_text: "secret_text",
    ManagedEndpointConnectorTokenKey_text: "secret_text",
    ApnsDeliveryJobSigningSecret_text: "secret_text",
    CloudMintKeyPair_privateKey: "secret_text",
    CloudMintKeyPair_publicKey: "plain_text",
    ApiToken_value: "secret_text",
    ApiToken_accountId: "plain_text",
    RelayApnsDeliveryQueue_queueName: "plain_text",
    RelayFcmDeliveryQueue_queueName: "plain_text",
    RelayTunnelReleaseQueue_queueName: "plain_text",
  },
  // Depends on the relay's stage and settings. Its installation says which of these it has.
  // The `prod` stage owns the DNS zones, so every other stage binds them by reference.
  optionalBindings: {
    RELAY_BLDER_TUNNEL_ZONE_ID: "plain_text",
    ManagedEndpointZone_zoneId: "plain_text",
    ManagedEndpointZone_name: "plain_text",
    RelayApiZone_zoneId: "plain_text",
    ref_ManagedEndpointZone____stack__undefined__stage__prod____zoneId: "plain_text",
    ref_ManagedEndpointZone____stack__undefined__stage__prod____name: "plain_text",
    ref_RelayApiZone____stack__undefined__stage__prod____zoneId: "plain_text",
    RELAY_DOMAIN: "secret_text",
    OIDC_ISSUER: "secret_text",
    OIDC_AUDIENCE: "secret_text",
    OIDC_ALLOWED_SUBJECT: "secret_text",
    CLERK_SECRET_KEY: "secret_text",
    CLERK_PUBLISHABLE_KEY: "secret_text",
    CLERK_JWT_AUDIENCE: "secret_text",
    CLERK_WEBHOOK_SIGNING_SECRET: "secret_text",
    APNS_ENABLED: "secret_text",
    APNS_ENVIRONMENT: "secret_text",
    APNS_TEAM_ID: "secret_text",
    APNS_KEY_ID: "secret_text",
    APNS_BUNDLE_ID: "secret_text",
    APNS_PRIVATE_KEY: "secret_text",
    FCM_SERVICE_ACCOUNT: "secret_text",
    T3CHAT_LINK_SECRET: "secret_text",
    T3CHAT_URL: "secret_text",
    RELAY_MANAGED_ENDPOINT_PROVIDER: "secret_text",
    RELAY_TUNNEL_CLEANUP_MODE: "secret_text",
    RELAY_LEGACY_TUNNEL_CLEANUP_MODE: "secret_text",
    RELAY_LEGACY_TUNNEL_GRACE_MINUTES: "secret_text",
    RELAY_DATABASE_URL: "secret_text",
    RELAY_DATABASE_ACCESS_CLIENT_ID: "secret_text",
    RELAY_DATABASE_ACCESS_CLIENT_SECRET: "secret_text",
    RELAY_DATABASE_ACCESS_HOST: "secret_text",
    AXIOM_TOKEN: "secret_text",
    AXIOM_API_KEY: "secret_text",
    PLANETSCALE_METRICS_TOKEN_ID: "secret_text",
    PLANETSCALE_METRICS_TOKEN: "secret_text",
    // Provisioned by hand. The Alchemy stack doesn't declare these three.
    RELAY_DATAFLARE_TRACES_URL: "plain_text",
    RELAY_DATAFLARE_KEY: "secret_text",
    RELAY_KVWN_DSN: "secret_text",
    ALCHEMY_OTEL_EXPORTERS: "secret_text",
    ALCHEMY_OTEL_SERVICE_NAME: "plain_text",
    MobileTelemetryAxiomIngestToken_token: "secret_text",
    RelayAnalyticsToken_value: "secret_text",
    RelayAnalyticsToken_accountId: "plain_text",
    RelayHyperdrive_hyperdriveId: "plain_text",
    RelayTracesDataset_name: "plain_text",
    RelayTracesDataset_otelTracesEndpoint: "plain_text",
    MobileLogsDataset_name: "plain_text",
    MobileLogsDataset_otelLogsEndpoint: "plain_text",
    MobileMetricsDataset_name: "plain_text",
    MobileMetricsDataset_otelMetricsEndpoint: "plain_text",
    RelayPostgresDatabase_organization: "plain_text",
    RelayPostgresDatabase_name: "plain_text",
    RelayPostgresDatabase_defaultBranch: "plain_text",
    RelayPostgresBranch_name: "plain_text",
    ref_RelayPostgresDatabase____stack__undefined__stage__prod____organization: "plain_text",
    ref_RelayPostgresDatabase____stack__undefined__stage__prod____name: "plain_text",
  },
  durableObjectClasses: ["HistoryMirrorObject", "HookInboxObject"],
  schedules: ["* * * * *", "*/5 * * * *"],
  preserve: ["bindings", "settings", "secrets", "routes", "migrations", "triggers"],
} as const;

const digest = Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/));
const Snapshot = Schema.Struct({
  stage: Schema.Literals(["staging", "production"]),
  targetDigest: digest,
  configurationDigest: digest,
  bindings: Schema.Record(
    Schema.NonEmptyString,
    Schema.Struct({ type: Schema.NonEmptyString, digest }),
  ),
  settingsDigest: digest,
  secretVersionsDigest: digest,
  routesDigest: digest,
  migrationsDigest: digest,
  triggersDigest: digest,
});

const decodePins = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      engines: Schema.Struct({ node: Schema.Literal("26.15.1") }),
      packageManager: Schema.Literal("pnpm@12.26.0"),
    }),
  ),
);
const decodeInstall = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ packageManager: Schema.Literal("pnpm@12.26.0") })),
);
const decodeSnapshot = Schema.decodeEffect(Schema.fromJsonString(Snapshot));
const snapshot = (text: string) =>
  decodeSnapshot(text, { onExcessProperty: "error" }).pipe(
    Effect.mapError(() => refuse("Expected a complete redacted infrastructure snapshot")),
  );

export const compareInfrastructure = Effect.fn("relay.compareInfrastructure")(function* (
  baseline: string,
  observed: string,
  configurationDigest: string,
) {
  const expected = yield* snapshot(baseline);
  const actual = yield* snapshot(observed);
  const allowed: Record<string, string> = {
    ...configuration.optionalBindings,
    ...configuration.requiredBindings,
  };
  if (
    expected.configurationDigest !== configurationDigest ||
    Object.entries(expected.bindings).some(([name, { type }]) => allowed[name] !== type) ||
    Object.entries(configuration.requiredBindings).some(
      ([name, type]) => expected.bindings[name]?.type !== type,
    ) ||
    !Schema.toEquivalence(Snapshot)(expected, actual)
  )
    return yield* refuse("Relay infrastructure differs from the approved baseline");
});

const hash = Effect.fnUntraced(function* (bytes: Uint8Array) {
  const service = yield* Digest.Digest;
  return "sha256:" + (yield* service.digestHex(Digest.sha256, bytes));
});
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value) + "\n");

const build = Effect.fn("relay.package")(function* (options: {
  readonly output: string;
  readonly verify: boolean;
  readonly fixture: boolean;
  readonly baseline: Option.Option<string>;
  readonly observed: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const home = yield* fs.makeTempDirectoryScoped();
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exec = Effect.fnUntraced(function* (executable: string, ...args: string[]) {
    const child = yield* spawner.spawn(
      ChildProcess.make(executable, args, {
        cwd: root,
        extendEnv: false,
        env: {
          HOME: home,
          PATH: "/usr/bin:/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_OPTIONAL_LOCKS: "0",
        },
        stdin: "ignore",
        stderr: "ignore",
      }),
    );
    const [out, code] = yield* Effect.all(
      [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
      { concurrency: "unbounded" },
    );
    if (code !== 0) return yield* refuse(`Relay build step failed: ${args[0]}`);
    return out.trim();
  });
  const read = (file: string) => fs.readFileString(path.join(root, file));
  const source = Effect.fnUntraced(function* () {
    if (yield* exec("git", "status", "--porcelain", "--untracked-files=normal"))
      return yield* refuse("Build from a clean checkout");
    const origin = yield* exec("git", "remote", "get-url", "origin");
    if (
      !/^(?:ssh:\/\/git@git\.forgegraf\.com\/|https:\/\/git\.forgegraf\.com\/|git@git\.forgegraf\.com:)gmackie\/t3code(?:\.git)?$/.test(
        origin,
      )
    )
      return yield* refuse("Unexpected relay repository");
    const commit = yield* exec("git", "rev-parse", "HEAD");
    if (
      !options.fixture &&
      commit !== (yield* exec("git", "rev-parse", "refs/remotes/origin/custom-local"))
    )
      return yield* refuse("Expected the protected custom-local tip");
    const tree = yield* exec("git", "rev-parse", "HEAD^{tree}");
    const lockfile = yield* read("pnpm-lock.yaml");
    // pnpm 12 prepends a separate document for its package manager bootstrap.
    if (lockfile.split("\n---\n").at(-1) !== (yield* read("node_modules/.pnpm/lock.yaml")))
      return yield* refuse("Install the frozen workspace lockfile");
    const lockfileDigest = yield* hash(new TextEncoder().encode(lockfile));
    return { commit, tree, lockfileDigest };
  });

  const pins = yield* decodePins(yield* read("package.json"));
  yield* decodeInstall(yield* read("node_modules/.modules.yaml"));
  if (process.versions.node !== pins.engines.node) return yield* refuse("Unexpected Node version");
  const before = yield* source();
  const intermediate = path.join(home, "worker.js");
  yield* exec(process.execPath, "infra/relay/scripts/bundle.ts", "--output", intermediate);
  const worker = yield* fs.readFile(intermediate);
  if (worker.length > MAX_WORKER_BYTES)
    return yield* refuse(
      `Relay worker.js is ${worker.length} bytes, over the ${MAX_WORKER_BYTES} byte limit`,
    );
  if (!options.verify) {
    const rebuilt = path.join(home, "rebuilt.js");
    yield* exec(process.execPath, "infra/relay/scripts/bundle.ts", "--output", rebuilt);
    if ((yield* hash(worker)) !== (yield* hash(yield* fs.readFile(rebuilt))))
      return yield* refuse("Relay build is not reproducible");
  }
  const text = new TextDecoder().decode(worker);
  if (
    !worker.length ||
    text.includes(root) ||
    /-----BEGIN [A-Z ]*PRIVATE KEY-----|sourceMappingURL=/.test(text)
  )
    return yield* refuse("Unexpected relay bundle contents");
  const config = json({
    ...configuration,
    postgresMigrationsTree: yield* exec("git", "rev-parse", "HEAD:infra/relay/migrations/postgres"),
    inboxStoreBlob: yield* exec("git", "rev-parse", "HEAD:infra/relay/src/hooks/HookInboxStore.ts"),
  });
  if (!Equal.equals(before, yield* source())) return yield* refuse("Source changed during build");
  const configurationDigest = yield* hash(config);
  if (Option.isSome(options.baseline) && Option.isSome(options.observed)) {
    yield* compareInfrastructure(
      yield* fs.readFileString(options.baseline.value),
      yield* fs.readFileString(options.observed.value),
      configurationDigest,
    );
    yield* Console.log("Relay infrastructure matches the supplied baseline");
  } else if (Option.isSome(options.baseline) || Option.isSome(options.observed)) {
    return yield* refuse("Supply both --baseline and --observed");
  }
  const manifest = json({
    schema: options.fixture ? "gmacko-relay.fixture.v1" : "gmacko-relay.package.v1",
    repository: "gmackie/t3code",
    branch: "custom-local",
    commit: before.commit,
    tree: before.tree,
    node: pins.engines.node,
    packageManager: pins.packageManager,
    lockfileDigest: before.lockfileDigest,
    configurationDigest,
    mainModule: "worker.js",
    modules: [
      {
        name: "worker.js",
        contentType: "application/javascript+module",
        size: worker.length,
        sha256: yield* hash(worker),
      },
    ],
  });
  const files = { "worker.js": worker, "configuration.json": config, "manifest.json": manifest };
  if (!options.verify) yield* fs.makeDirectory(options.output, { mode: 0o700 });
  if ((yield* fs.lstat(options.output)).type !== "Directory")
    return yield* refuse("Expected a real package directory");
  for (const [name, bytes] of Object.entries(files)) {
    const file = path.join(options.output, name);
    if (!options.verify) yield* fs.writeFile(file, bytes, { flag: "wx" });
    if (
      (yield* fs.lstat(file)).type !== "File" ||
      (yield* hash(yield* fs.readFile(file))) !== (yield* hash(bytes))
    )
      return yield* refuse(`Relay package mismatch: ${name}`);
  }
  if ((yield* fs.readDirectory(options.output)).length !== Object.keys(files).length)
    return yield* refuse("Unexpected relay package files");
  yield* Console.log(yield* hash(manifest));
});

if (import.meta.main) {
  const command = Command.make(
    "gmacko-relay-package",
    {
      output: Flag.String("output"),
      verify: Flag.Boolean("verify").pipe(Flag.withDefault(false)),
      fixture: Flag.Boolean("fixture").pipe(Flag.withDefault(false)),
      baseline: Flag.String("baseline").pipe(Flag.optional),
      observed: Flag.String("observed").pipe(Flag.optional),
    },
    (options) => Effect.scoped(build(options)),
  );
  Command.run(command, { version: "1" }).pipe(
    Effect.provide([NodeServices.layer, Digest.layerWebCrypto]),
    NodeRuntime.runMain,
  );
}
