#!/usr/bin/env node
// The protected observer never receives provider write, state-store, or
// receipt issuance authority. Only reconcile externally supplied evidence.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { Change, Intent, Worker } from "../infra/relay/src/legacyRelayIntent.ts";
import { relayAccess } from "./gmacko-relay-access.ts";

const targetId = "bba5e326-6222-4e52-877d-f4def3ef9874";
const health = "https://relay.gmac.io/health";
const uuid = Schema.String.check(Schema.isUUID());
const sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));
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
const isReceiptError = Schema.is(ReceiptError);
const fail = (message: string) => Effect.fail(new ReceiptError({ message }));

// Never include CLI output, an HTTP request or the raw Alchemy state in diagnostics.
const decode = <S extends Schema.Codec<unknown, unknown>>(schema: S, text: string, label: string) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(
    Effect.mapError(
      (cause) => new ReceiptError({ cause: Redacted.make(cause), message: `Invalid ${label}` }),
    ),
  );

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
  const lanes = result.targets.filter((row) => row.targetId === targetId);
  const [lane] = lanes;
  const [pr] = result.report.prs;
  const proof = pr?.targets[targetId];
  const expected = dryRun ? "would_credit" : "queued";
  if (
    result.dryRun !== dryRun ||
    result.refusals.length > 0 ||
    lanes.length !== 1 ||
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

const Deployments = Schema.Array(
  Schema.Struct({
    id: uuid,
    created_on: Schema.String,
    versions: Schema.Array(Schema.Struct({ version_id: uuid, percentage: Schema.Number })),
  }),
);

const serving = Effect.fn("relay.serving")(function* (text: string) {
  const deployments = yield* decode(Deployments, text, "Cloudflare deployments");
  const [live, previous, older] = deployments.toSorted(
    (a, b) => Date.parse(b.created_on) - Date.parse(a.created_on),
  );
  if (
    deployments.some((d) => !Number.isFinite(Date.parse(d.created_on))) ||
    !live ||
    (previous && Date.parse(previous.created_on) === Date.parse(live.created_on)) ||
    live.versions.length !== 1 ||
    live.versions[0]?.percentage !== 100
  )
    return yield* fail("Expected one unambiguous serving version at 100%");
  const predecessor =
    previous &&
    previous.versions.length === 1 &&
    previous.versions[0]?.percentage === 100 &&
    (!older || Date.parse(older.created_on) < Date.parse(previous.created_on))
      ? { deploymentId: previous.id, versionId: previous.versions[0].version_id }
      : undefined;
  return { deploymentId: live.id, versionId: live.versions[0].version_id, predecessor };
});

export const verifyServing = Effect.fn("relay.verifyServing")(function* (
  worker: Worker,
  text: string,
) {
  const live = yield* serving(text);
  if (live.deploymentId !== worker.deploymentId || live.versionId !== worker.versionId)
    return yield* fail("Cloudflare is not serving the recorded API version at 100%");
  return live.predecessor;
});

const Healthy = Schema.Struct({ ok: Schema.Literal(true), service: Schema.Literal("relay") });
export const verifyHealth = Effect.fn("relay.verifyHealth")(function* (
  expected: string,
  status: number,
  version: string | undefined,
  body: string,
) {
  if (version !== expected) return yield* fail("Missing or unexpected serving version");
  if (status !== 200) return yield* fail("Relay database health check failed");
  yield* decode(Healthy, body, "relay database health result");
});

const ReceiptEvidence = Schema.Struct({
  operationId: uuid,
  deploymentId: uuid,
  release: Release,
  reports: Schema.NonEmptyArray(
    Schema.Struct({
      lookup: Schema.String,
      preview: Schema.String,
      queued: Schema.String,
    }),
  ),
});

export const reconcile = Effect.fn("relay.reconcile")(function* (
  intentText: string,
  evidenceText: string,
  live: Worker,
  predecessor: Pick<Worker, "deploymentId" | "versionId"> | undefined,
) {
  const intent = yield* decode(Intent, intentText, "legacy intent");
  const evidence = yield* decode(ReceiptEvidence, evidenceText, "receipt evidence");
  const { release, reports, deploymentId } = evidence;
  if (
    intent.operationId !== evidence.operationId ||
    intent.commit !== release.commit ||
    intent.predecessor.deploymentId !== predecessor?.deploymentId ||
    intent.predecessor.versionId !== predecessor.versionId ||
    intent.predecessor.workerName !== live.workerName ||
    intent.predecessor.accountId !== live.accountId ||
    intent.predecessor.deploymentId === live.deploymentId ||
    intent.predecessor.versionId === live.versionId ||
    !Schema.toEquivalence(Worker)(live, release.worker) ||
    !Schema.toEquivalence(Release.fields.changes)(intent.changes, release.changes) ||
    reports.length !== release.changes.length
  )
    return yield* fail("Ambiguous legacy outcome. Reconcile independently without replay.");
  for (const [index, change] of release.changes.entries()) {
    const report = reports[index]!;
    const merged = yield* selectMergedChange(report.lookup, change.headSha);
    if (merged.id !== change.id) return yield* fail("Unexpected merged changeset");
    yield* validateReceipt(report.preview, release, change, deploymentId, true);
    yield* validateReceipt(report.queued, release, change, deploymentId, false);
  }
  return intent.operationId;
});

const modes = ["check", "preflight", "deploy", "retry"] as const;
const run = Effect.fn("relay.release")(function* (mode: (typeof modes)[number]) {
  if (mode === "deploy") return yield* fail("Legacy relay deployment is disabled");
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pending = path.join(
    yield* HostProcess.HomeDirectory,
    ".local/state/t3code/gmackonnect-relay.json",
  );
  const hasIntent = yield* fs.exists(pending + ".intent");
  const hasEvidence = yield* fs.exists(pending);
  if (yield* fs.exists(pending + ".lock"))
    return yield* fail("Reconcile the outstanding release lock first");
  if (mode === "retry" ? !hasIntent || !hasEvidence : hasIntent || hasEvidence)
    return yield* fail(
      "Missing or outstanding release evidence. Reconcile independently without replay.",
    );
  const stdio = yield* Stdio.Stdio;
  if (yield* stdio.stdinIsTerminal) return yield* fail("Expected protected observer input");
  const input = yield* stdio.stdin.pipe(Stream.decodeText(), Stream.mkString);
  const access = yield* relayAccess(Redacted.make(input));
  const { deploymentId, versionId } = yield* serving(yield* access.deployments());
  const worker = {
    workerName: access.workerName,
    accountId: access.accountId,
    deploymentId,
    versionId,
  };
  const client = yield* HttpClient.HttpClient;
  yield* Effect.forEach(
    ["https://relay.blder.bot/health", health],
    (url) =>
      client
        .execute(
          HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("cache-control", "no-cache")),
        )
        .pipe(
          Effect.flatMap((response) =>
            response.text.pipe(
              Effect.flatMap((body) =>
                verifyHealth(
                  worker.versionId,
                  response.status,
                  response.headers["x-runway-version"],
                  body,
                ),
              ),
            ),
          ),
          Effect.timeout("30 seconds"),
          Effect.mapError((error) =>
            isReceiptError(error)
              ? error
              : new ReceiptError({
                  message: "Relay health unavailable",
                  cause: Redacted.make(error),
                }),
          ),
        ),
    { discard: true },
  );
  const predecessor = yield* verifyServing(worker, yield* access.deployments());
  if (mode === "retry") {
    const operationId = yield* reconcile(
      yield* fs.readFileString(pending + ".intent"),
      yield* fs.readFileString(pending),
      worker,
      predecessor,
    );
    yield* Console.log(
      `Receipt evidence matches operation ${operationId}. Verify delivery independently. Journal retained.`,
    );
  }
  yield* Console.log(
    `Observed ${worker.deploymentId} serving ${worker.versionId} at 100% with healthy database`,
  );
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
