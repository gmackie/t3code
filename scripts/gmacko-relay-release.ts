#!/usr/bin/env node
// A targeted Alchemy deploy (--include Api) skips downstream actions. Report its
// actual serving version here, outside the stack and its credential boundary.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Argument, Command } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { relayAccess } from "./gmacko-relay-access.ts";

const server = "https://forgegraf.com";
const targetId = "bba5e326-6222-4e52-877d-f4def3ef9874";
const health = "https://relay.gmac.io/health";
const target = "t3code-gmackonnect-relay-api";
const uuid = Schema.String.check(Schema.isUUID());
const sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));
const Worker = Schema.Struct({
  workerName: Schema.NonEmptyString,
  accountId: Schema.NonEmptyString,
  deploymentId: uuid,
  versionId: uuid,
});
const Change = Schema.Struct({ id: uuid, headSha: sha });
const Release = Schema.Struct({
  worker: Worker,
  commit: sha,
  changes: Schema.NonEmptyArray(Change),
});
type Release = typeof Release.Type;
type Worker = typeof Worker.Type;
const Report = Schema.Struct({
  dryRun: Schema.Boolean,
  refusals: Schema.Array(Schema.Unknown),
  targets: Schema.Array(
    Schema.Struct({
      targetId: uuid,
      stage: Schema.String,
      deploymentId: Schema.optional(uuid),
      commitSha: Schema.optional(sha),
      artifact: Schema.optional(Schema.String),
      health: Schema.optional(
        Schema.Struct({ status: Schema.String, url: Schema.optional(Schema.String) }),
      ),
    }),
  ),
  report: Schema.Struct({
    prs: Schema.Array(
      Schema.Struct({
        changesetId: uuid,
        mergeCommitSha: sha,
        outcome: Schema.String,
        prUrl: Schema.String,
        targets: Schema.Record(
          Schema.String,
          Schema.Struct({
            outcome: Schema.String,
            proof: Schema.optional(Schema.String),
            eventId: Schema.optional(Schema.String),
          }),
        ),
      }),
    ),
  }),
});

class ReceiptError extends Schema.TaggedError<ReceiptError>()("ReceiptError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
}) {}
const fail = (message: string) => Effect.fail(new ReceiptError({ message }));

// Never include CLI output, an HTTP request or the raw Alchemy state in diagnostics.
const decode = <S extends Schema.Codec<unknown, unknown>>(schema: S, text: string, label: string) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(
    Effect.mapError(
      (cause) => new ReceiptError({ cause: Redacted.make(cause), message: `Invalid ${label}` }),
    ),
  );

const output = Effect.fn("relay.output")(function* (
  cwd: string,
  executable: string,
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
  extendEnv = true,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(executable, args, {
          cwd,
          env,
          extendEnv,
          stdin: "ignore",
          stderr: "ignore",
        }),
      );
      const [text, code] = yield* Effect.all(
        [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
        { concurrency: "unbounded" },
      );
      if (code !== 0) return yield* fail(`${executable} ${args[0]} failed (exit ${code})`);
      return text.trim();
    }),
  );
});

const request = Effect.fn("relay.request")(function* (req: HttpClientRequest.HttpClientRequest) {
  const client = yield* HttpClient.HttpClient;
  return yield* client
    .pipe(HttpClient.filterStatusOk)
    .execute(HttpClientRequest.setHeader(req, "User-Agent", "T3Code-DeploymentVerification"))
    .pipe(
      Effect.flatMap((response) => response.text),
      Effect.timeout("30 seconds"),
      Effect.mapError(
        (cause) =>
          new ReceiptError({
            cause: Redacted.make(cause),
            message: `Failed ${req.method} ${req.url}`,
          }),
      ),
    );
});

const lookup = Effect.fn("relay.lookup")(function* (root: string, commit: string) {
  const credential = Redacted.make(
    yield* output(root, "forge", ["creds", "get", "forgegraph", "--show", "--server", server]),
  );
  const response = yield* request(
    HttpClientRequest.get(
      `${server}/api/v1/changesets/lookup?owner=gmackie&repo=t3code&status=merged&headSha=${commit}`,
    ).pipe(HttpClientRequest.bearerToken(credential)),
  );
  return yield* selectMergedChange(response, commit);
});

const Lookup = Schema.Struct({
  changesets: Schema.Array(
    Schema.Struct({
      ...Change.fields,
      sourceBranch: Schema.NonEmptyString,
      targetBranch: Schema.NonEmptyString,
    }),
  ),
});

export const selectMergedChange = Effect.fn("relay.selectMergedChange")(function* (
  response: string,
  commit: string,
) {
  const { changesets } = yield* decode(Lookup, response, "changeset lookup");
  // ForgeGraph also returns the moving custom-local branch record at the tip.
  // Only the merge from a distinct source branch can own the PR receipt.
  const matches = changesets.filter(
    (row) => row.targetBranch === "custom-local" && row.sourceBranch !== row.targetBranch,
  );
  const [change] = matches;
  if (matches.length !== 1 || !change || change.headSha !== commit) {
    return yield* fail(`Expected one merged t3code PR for ${commit}`);
  }
  return { id: change.id, headSha: change.headSha };
});

export const validateReceipt = Effect.fn("relay.validateReceipt")(function* (
  text: string,
  release: Release,
  change: typeof Change.Type,
  deployment: string,
  dryRun: boolean,
) {
  const result = yield* decode(Report, text, "ForgeGraph receipt report");
  const lane = result.targets.find((row) => row.targetId === targetId);
  const [pr] = result.report.prs;
  const proof = pr?.targets[targetId];
  const expected = dryRun ? "would_credit" : "queued";
  if (
    result.dryRun !== dryRun ||
    result.refusals.length > 0 ||
    lane?.stage !== "production" ||
    lane.deploymentId !== deployment ||
    lane.commitSha !== release.commit ||
    lane.artifact !== release.worker.versionId ||
    lane.health?.status !== "passed" ||
    lane.health.url !== health ||
    result.report.prs.length !== 1 ||
    pr?.changesetId !== change.id ||
    pr.mergeCommitSha !== change.headSha ||
    pr.outcome !== expected ||
    proof?.outcome !== expected ||
    proof.proof !== (change.headSha === release.commit ? "exact" : "ancestor") ||
    (!dryRun && !proof.eventId) ||
    Object.entries(pr.targets).some(
      ([id, item]) =>
        id !== targetId && item.outcome !== "not_required" && item.outcome !== "already_credited",
    )
  )
    return yield* fail(
      `ForgeGraph refused or could not verify the scoped relay receipt for ${change.headSha} (${pr?.outcome ?? "no PR"})`,
    );
  return `${pr.prUrl} ${proof.proof} ${proof.eventId ?? "dry run"}`;
});

const reportUpload = Effect.fn("relay.reportUpload")(function* (
  release: Release,
  token: Redacted.Redacted,
) {
  // Omitting health here avoids the callback's app-wide ancestor fan-out.
  // The scoped backfill verifies the live version and probes health itself.
  const response = yield* request(
    HttpClientRequest.post(`${server}/api/fg/deploys/complete`).pipe(
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.bodyJsonUnsafe({
        app: "t3code",
        status: "success",
        targetId,
        workerName: release.worker.workerName,
        commitSha: release.commit,
        executionId: release.worker.deploymentId,
        workerVersion: release.worker.versionId,
      }),
    ),
  );
  const result = yield* decode(
    Schema.Struct({
      ok: Schema.Literal(true),
      status: Schema.Literal("success"),
      deploymentId: uuid,
    }),
    response,
    "upload acknowledgement",
  );
  return result.deploymentId;
});

const Targets = Schema.Array(
  Schema.Struct({
    id: uuid,
    name: Schema.String,
    platform: Schema.String,
    config: Schema.Unknown,
  }),
);
const RelayConfig = Schema.Struct({
  deliveryMode: Schema.Literal("manual"),
  healthCheckUrl: Schema.Literal(health),
  watchPaths: Schema.NonEmptyArray(Schema.NonEmptyString),
  workerName: Schema.NonEmptyString,
  cloudflareAccountId: Schema.NonEmptyString,
  disabled: Schema.optional(Schema.Literal(false)),
});
const isRelayConfig = Schema.is(RelayConfig);
const Deployments = Schema.Array(
  Schema.Struct({
    id: uuid,
    created_on: Schema.String,
    versions: Schema.Array(Schema.Struct({ version_id: uuid, percentage: Schema.Number })),
  }),
);

export const verifyServing = Effect.fn("relay.verifyServing")(function* (
  worker: Worker,
  text: string,
) {
  const deployments = yield* decode(Deployments, text, "Cloudflare deployments");
  const [live] = deployments.toSorted(
    (a, b) => Date.parse(b.created_on) - Date.parse(a.created_on),
  );
  if (
    deployments.some((d) => !Number.isFinite(Date.parse(d.created_on))) ||
    live?.id !== worker.deploymentId ||
    live.versions.length !== 1 ||
    live.versions[0]?.version_id !== worker.versionId ||
    live.versions[0].percentage !== 100
  )
    return yield* fail("Cloudflare is not serving the recorded API version at 100%");
});

const encodeRelease = Schema.encodeEffect(Schema.fromJsonString(Release));
const decodeRelease = Schema.decodeUnknownEffect(Release);

const modes = ["check", "preflight", "deploy", "retry"] as const;
const run = Effect.fn("relay.release")(function* (mode: (typeof modes)[number]) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const relay = path.join(root, "infra/relay");
  const forge = (...args: string[]) =>
    output(root, "forge", [...args, "--json", "--server", server], { FG_APP: "t3code" });
  const git = (...args: string[]) => output(root, "git", args);
  const dir = path.join(yield* HostProcess.HomeDirectory, ".local/state/t3code");
  const pending = path.join(dir, "gmackonnect-relay.json");
  const lock = pending + ".lock";
  const scratch =
    mode === "deploy" ? path.join(lock, String(process.pid)) : yield* fs.makeTempDirectoryScoped();
  const candidates = yield* decode(
    Targets,
    yield* forge("target", "list", "production"),
    "production targets",
  );
  const lane = candidates.find(
    (t) => t.id === targetId && t.name === target && t.platform === "cloudflare-workers",
  );
  if (!isRelayConfig(lane?.config))
    return yield* fail("Expected enabled manual GMACKO relay target");
  const config = lane.config;
  // The production state store requires Alchemy v9 support. Keep its CLI and providers
  // together, isolated from the workspace's older Alchemy and from preview stages.
  const runtime = path.join(
    yield* HostProcess.HomeDirectory,
    ".local/share/t3code/relay-alchemy/node_modules",
  );
  const alchemy = path.join(runtime, ".bin/alchemy");
  if (mode === "deploy" || mode === "retry") {
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
    yield* Effect.acquireRelease(fs.makeDirectory(lock, { mode: 0o700 }), () =>
      fs.remove(lock, { recursive: true }).pipe(Effect.orDie),
    );
  }
  if (mode === "deploy") yield* fs.makeDirectory(scratch, { mode: 0o700 });

  const stdin = Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio;
    if (yield* stdio.stdinIsTerminal) return yield* fail("Pipe release credentials on stdin");
    const value = (yield* stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)).trim();
    if (!value) return yield* fail("Missing release credentials");
    return Redacted.make(value);
  });
  const access =
    mode !== "check"
      ? yield* relayAccess(
          yield* stdin,
          config.cloudflareAccountId,
          config.workerName,
          scratch,
          mode,
        )
      : undefined;
  const state = Effect.fn("relay.state")(function* () {
    const row = yield* decode(
      Schema.Struct({
        logicalId: Schema.Literal("Api"),
        status: Schema.Literals(["created", "updated", "replaced"]),
        attr: Schema.Struct({ ...Worker.fields, workerId: Schema.optional(Schema.NonEmptyString) }),
      }),
      yield* output(
        path.dirname(runtime),
        alchemy,
        [
          "state",
          "read",
          "T3CodeRelay/prod/Api",
          "--backend",
          "cloudflare",
          "--log-level",
          "error",
          "--no-input",
        ],
        access?.alchemyEnv,
        !access,
      ),
      "Alchemy API state",
    );
    const worker = row.attr;
    if (worker.workerName !== config.workerName || worker.accountId !== config.cloudflareAccountId)
      return yield* fail("Production target and Alchemy disagree");
    if (access && worker.workerId !== access.workerId)
      return yield* fail("Production Worker ID changed");
    return worker;
  });

  const serving = Effect.fn("relay.serving")(function* () {
    const worker = yield* state();
    yield* verifyServing(
      worker,
      access
        ? yield* access.deployments()
        : yield* output(
            scratch,
            "wrangler",
            ["deployments", "list", "--name", worker.workerName, "--json"],
            {
              CLOUDFLARE_ACCOUNT_ID: worker.accountId,
              WRANGLER_SEND_METRICS: "false",
            },
          ),
    );
    return worker;
  });

  const receipt = Effect.fn("relay.receipt")(function* (
    release: Release,
    deployment: string,
    change: typeof Change.Type,
    dryRun: boolean,
  ) {
    const text = yield* forge(
      "receipts",
      "backfill",
      "--app",
      "t3code",
      "--changeset",
      change.id,
      "--expected-head",
      change.headSha,
      ...(dryRun ? ["--dry-run"] : []),
    );
    yield* Console.log(yield* validateReceipt(text, release, change, deployment, dryRun));
  });

  const verifySource = Effect.fn("relay.verifySource")(function* (activeCommit: string) {
    const commit = yield* git("rev-parse", "HEAD");
    const tip = yield* git(
      "ls-remote",
      "ssh://git@git.forgegraf.com/gmackie/t3code.git",
      "refs/heads/custom-local",
    );
    if (!tip.startsWith(commit + "\t") || (yield* git("status", "--porcelain")))
      return yield* fail("Deploy from a clean custom-local tip");
    yield* git("merge-base", "--is-ancestor", activeCommit, commit);
    if ((yield* Config.String("RELAY_DOMAIN")) !== new URL(health).hostname) {
      return yield* fail("Expected the GMACKO production relay domain");
    }
    return commit;
  });

  const before = yield* serving();
  const history = yield* decode(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        status: Schema.String,
        batchId: Schema.NullishOr(Schema.String),
        versionId: Schema.NullishOr(Schema.String),
        commitSha: Schema.NullishOr(Schema.String),
      }),
    ),
    yield* forge("deploy", "history", "--stage", "production"),
    "ForgeGraph history",
  );
  const current = history.find(
    (d) =>
      d.status === "active" &&
      d.batchId === before.deploymentId &&
      d.versionId === before.versionId,
  );
  if (mode === "check" || mode === "preflight") {
    if (!current || !Schema.is(sha)(current.commitSha))
      return yield* fail("No matching active deployment");
    if (mode === "preflight") yield* verifySource(current.commitSha);
    const last = yield* git(
      "--literal-pathspecs",
      "log",
      "-1",
      "--first-parent",
      "--format=%H",
      current.commitSha,
      "--",
      ...config.watchPaths,
    );
    if (!last) return yield* fail("Missing relay history for the active deployment");
    const change = yield* lookup(root, last);
    return yield* receipt(
      { worker: before, commit: current.commitSha, changes: [change] },
      current.id,
      change,
      true,
    );
  }

  if (!access) return yield* fail("Missing scoped Cloudflare release credentials");
  const token = access.reporting;

  const previous = (yield* fs.exists(pending))
    ? yield* decode(Release, yield* fs.readFileString(pending), "pending release")
    : undefined;
  const save = Effect.fn("relay.save")(function* (release: Release) {
    const tmp = pending + ".tmp";
    yield* fs.writeFileString(tmp, yield* encodeRelease(release), { mode: 0o600 });
    yield* fs.rename(tmp, pending);
  });
  const deploy = Effect.fn("relay.deploy")(function* () {
    if (previous && previous.commit !== current?.commitSha)
      return yield* fail("Reconcile pending evidence before deploying");
    if (!current || !Schema.is(sha)(current.commitSha))
      return yield* fail("Reconcile the active deployment before releasing");
    const commit = yield* verifySource(current.commitSha);
    const revisions = yield* git(
      "--literal-pathspecs",
      "log",
      "--first-parent",
      "--format=%H",
      `${current.commitSha}..${commit}`,
      "--",
      ...config.watchPaths,
    );
    if (!revisions) return yield* fail("No relay changes since the serving revision");
    const changes = yield* Effect.forEach(revisions.split("\n"), (revision) =>
      lookup(root, revision),
    );
    // A mixed PR can still be waiting for the Bob service when a later fix ships.
    // Re-prove its inclusion on the newer deployment without blocking the release.
    changes.push(...(previous?.changes ?? []));
    yield* Console.log(`Releasing GMACKO API from ${commit}`);
    const stage = path.join(scratch, "infra/relay");
    for (const file of ["tsconfig.base.json", "tsconfig.effect.json"]) {
      yield* fs.copyFile(path.join(root, file), path.join(scratch, file));
    }
    yield* fs.makeDirectory(path.join(stage, "node_modules"), { recursive: true });
    yield* fs.symlink(runtime, path.join(scratch, "node_modules"));
    for (const name of ["src", "migrations", "package.json", "tsconfig.json", "alchemy.run.ts"]) {
      yield* fs.copy(path.join(relay, name), path.join(stage, name));
    }
    const deps = path.join(relay, "node_modules");
    for (const name of yield* fs.readDirectory(deps)) {
      if (
        !name.startsWith(".") &&
        !["alchemy", "@alchemy.run", "@distilled.cloud"].includes(name)
      ) {
        yield* fs.symlink(path.join(deps, name), path.join(stage, "node_modules", name));
      }
    }
    // Only this child can consume the permit in the locked staging tree.
    yield* fs.writeFileString(path.join(scratch, "permit"), "", {
      flag: "wx",
      mode: 0o600,
    });
    yield* output(
      stage,
      alchemy,
      ["deploy", "--stage", "prod", "--no-input", "--include", "Api", "--yes"],
      {
        ...access.alchemyEnv,
        T3CODE_RELAY_CLIENT_CONFIG_ENV: path.join(scratch, "client.env"),
      },
      false,
    );
    const worker = yield* state().pipe(
      Effect.retry({ times: 2, schedule: Schedule.spaced("5 seconds") }),
    );
    if (
      worker.deploymentId === before.deploymentId ||
      worker.versionId === before.versionId ||
      (yield* git("rev-parse", "HEAD")) !== commit ||
      (yield* git("status", "--porcelain"))
    )
      return yield* fail("No new API version or source changed during release. No receipt issued");
    const release = yield* decodeRelease({ worker, commit, changes });
    yield* save(release);
    return release;
  });

  const release = mode === "retry" ? previous : yield* deploy();
  if (!release) return yield* fail("No pending release");
  const deliver = Effect.fn("relay.deliver")(function* () {
    const live = yield* serving();
    if (
      live.versionId !== release.worker.versionId ||
      live.deploymentId !== release.worker.deploymentId ||
      live.workerName !== release.worker.workerName ||
      live.accountId !== release.worker.accountId
    )
      return yield* fail("The pending release no longer serves traffic");
    yield* request(HttpClientRequest.get(health));
    if (mode === "retry" && current && current.commitSha !== release.commit)
      return yield* fail("Conflicting source for this deployment");
    if (mode === "deploy" || !current) {
      // The completion endpoint also resolves the platform's own failure alert.
      const { alerts } = yield* decode(
        Schema.Struct({
          alerts: Schema.Array(
            Schema.Struct({
              type: Schema.String,
              app: Schema.NullishOr(Schema.String),
              message: Schema.String,
            }),
          ),
        }),
        yield* forge("alerts", "list"),
        "active alerts",
      );
      if (
        alerts.some(
          (a) =>
            a.type === "deploy_failed" && (!a.app || a.message.startsWith("Deploy failed for ")),
        )
      )
        return yield* fail("A platform deployment alert must be reconciled first");
    }
    return mode === "retry" && current ? current.id : yield* reportUpload(release, token);
  });
  const retry = { times: 2, schedule: Schedule.spaced("5 seconds") };
  const deployment = yield* deliver().pipe(
    Effect.retry(retry),
    Effect.tapError(() =>
      Console.error("Upload complete. Run retry to finish reporting without redeploying."),
    ),
  );
  const missing = [];
  for (const change of release.changes) {
    const result = yield* receipt(release, deployment, change, true).pipe(
      Effect.andThen(receipt(release, deployment, change, false)),
      Effect.retry(retry),
      Effect.result,
    );
    if (result._tag === "Failure") {
      missing.push(change);
      yield* Console.error(`Pending ${change.headSha}: ${result.failure.message}`);
    }
  }
  if (missing.length > 0) {
    yield* save(yield* decodeRelease({ ...release, changes: missing }));
    return yield* fail("Run retry when outstanding delivery checks are ready");
  }
  yield* fs.remove(pending);
});

const command = Command.make(
  "gmacko-relay-release",
  {
    mode: Argument.Literals("mode", modes),
  },
  ({ mode }) => Effect.scoped(run(mode)),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto]),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    NodeRuntime.runMain,
  );
}
