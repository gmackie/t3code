// oxlint-disable-next-line effecttsgo/node-builtin-import -- the digest binds the exact bytes, not the Base64 transport.
import * as NodeCrypto from "node:crypto";
import { BobExecutionRequest, bobOperationSchemas } from "@t3tools/contracts/bobContract";
import {
  BobBundleQuery,
  BobCoordinationError,
  type BobBundle,
  type RecordExecutionReceiptInput,
} from "@t3tools/contracts/bobCoordination";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Bob from "./BobCoordination.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as ProcessRunner from "../processRunner.ts";
import { canonical, denied, invalid, boundToProject } from "./ExecutionPolicy.ts";

const digestBytes = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const candidateRef = "refs/heads/candidate";
const limit = 32 * 1024 * 1024;
const decodeQuery = Schema.decodeUnknownEffect(BobBundleQuery, { onExcessProperty: "error" });
const decodeRequest = Schema.decodeEffect(Schema.fromJsonString(BobExecutionRequest));
const decodeReceipt = Schema.decodeEffect(
  Schema.fromJsonString(bobOperationSchemas.get("RecordExecutionReceipt")!.input),
);
const unavailable = () =>
  new BobCoordinationError({
    status: 409,
    code: "CandidateMismatch",
    message: "The private candidate could not be verified.",
  });
const asBobError = Schema.is(BobCoordinationError);
const readBounded = Effect.fn("ExecutionBundle.readBounded")(function* (
  fs: FileSystem.FileSystem,
  path: string,
) {
  const stat = yield* fs.stat(path);
  if (stat.type !== "File" || stat.size > limit || stat.size === 0n) return yield* unavailable();
  const bytes = yield* fs.readFile(path);
  if (bytes.length > limit || !bytes.length) return yield* unavailable();
  return bytes;
});

// Repack in a repository with no remotes, hooks, replace refs, or inherited
// object directory. Only the new commits and objects above the base may leave.
export const prepare = Effect.fn("ExecutionBundle.prepare")(function* (input: {
  fs: FileSystem.FileSystem;
  runner: ProcessRunner.ProcessRunner["Service"];
  stateDir: string;
  bundlePath: string;
  baseRevision: string;
  commitSha: string;
}) {
  const { fs, runner, stateDir, bundlePath, baseRevision, commitSha } = input;
  if (!/^[0-9a-f]{40}$/.test(baseRevision) || baseRevision === commitSha)
    return yield* unavailable();
  const directory = `${stateDir}/bob-candidates`;
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  const cwd = yield* fs.makeTempDirectoryScoped({ directory, prefix: "stage-" });
  const git = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
    const result = yield* runner.run({
      command: "git",
      cwd,
      args: [
        "--no-replace-objects",
        "-c",
        "protocol.allow=never",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "pack.threads=1",
        ...args,
      ],
      env: {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_COUNT: "0",
        GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
        GIT_OBJECT_DIRECTORY: undefined,
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_INDEX_FILE: undefined,
      },
      timeout: "30 seconds",
      maxOutputBytes: 4096,
    });
    if (result.code !== 0 || result.stdoutTruncated) return yield* unavailable();
    return result.stdout.trim();
  });
  yield* git(["init", "--quiet", "--bare", "--template="]);
  yield* git(["bundle", "unbundle", bundlePath]);
  yield* git(["merge-base", "--is-ancestor", baseRevision, commitSha]);
  // A merge from an unrelated branch can otherwise smuggle its entire history through.
  const history = yield* git(["rev-list", "--boundary", commitSha, `^${baseRevision}`]);
  const lines = history.split("\n");
  if (
    lines.filter((line) => line.startsWith("-")).join() !== `-${baseRevision}` ||
    (yield* git(["rev-list", "--max-parents=0", commitSha, `^${baseRevision}`]))
  )
    return yield* unavailable();
  yield* git(["update-ref", candidateRef, commitSha]);
  const path = `${cwd}/result.bundle`;
  yield* git(["bundle", "create", path, candidateRef, `^${baseRevision}`]);
  if ((yield* git(["bundle", "list-heads", path])) !== `${commitSha} ${candidateRef}`)
    return yield* unavailable();
  const artifactDigest = digestBytes(yield* readBounded(fs, path));
  yield* fs.chmod(path, 0o600);
  yield* fs.rename(path, `${directory}/${artifactDigest}.bundle`);
  return `t3-private-candidate:sha256:${artifactDigest}`;
}, Effect.scoped);

export const makeExport = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const config = yield* Bob.BobConfiguration;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const server = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  return Effect.fn("ExecutionBundle.export")(
    function* (subject: string, raw: unknown) {
      const input = yield* decodeQuery(raw).pipe(Effect.mapError(invalid));
      if (
        subject !== input.audience ||
        input.environmentId !== (yield* environment.getEnvironmentId)
      )
        return yield* denied();
      const settings = yield* config.read;
      const grant = settings.verifierGrants?.find(
        ({ artifactDigest: _digest, expiresAt: _until, ...query }) =>
          canonical(query) === canonical(input),
      );
      if (!grant || !(Date.parse(grant.expiresAt) > (yield* Clock.currentTimeMillis)))
        return yield* denied();
      const [row] = yield* sql<{
        owner: string;
        request_json: string;
        payload_json: string;
      }>`SELECT a.owner,a.request_json,r.payload_json FROM bob_execution_admissions a JOIN bob_execution_receipts r ON a.request_id=r.request_id WHERE a.request_id=${input.requestId} AND a.attempt_id=${input.attemptId} AND a.launched=1`;
      if (!row || row.owner === subject) return yield* denied();
      const request = yield* decodeRequest(row.request_json);
      const receipt = (yield* decodeReceipt(row.payload_json)) as RecordExecutionReceiptInput;
      if (
        !boundToProject(settings, request) ||
        request.workspace.baseRevision !== input.baseRevision ||
        request.target.environmentId !== input.environmentId ||
        receipt.environmentId !== input.environmentId ||
        receipt.outcome !== "succeeded" ||
        receipt.publishedHead ||
        receipt.executionId !== input.executionId ||
        receipt.attemptId !== input.attemptId ||
        receipt.sourceSnapshot.commitSha !== input.commitSha ||
        canonical(receipt.sourceSnapshot.repository) !== canonical(input.repository) ||
        canonical(request.target.repository) !== canonical(input.repository) ||
        receipt.sourceSnapshot.treeDigest !== input.treeDigest ||
        !receipt.evidenceRefs.includes(`t3-private-candidate:sha256:${grant.artifactDigest}`)
      )
        return yield* unavailable();
      const bytes = yield* readBounded(
        fs,
        `${server.stateDir}/bob-candidates/${grant.artifactDigest}.bundle`,
      );
      if (digestBytes(bytes) !== grant.artifactDigest) return yield* unavailable();
      if (Date.parse(grant.expiresAt) <= (yield* Clock.currentTimeMillis)) return yield* denied();
      return { ...grant, bundleBase64: Buffer.from(bytes).toString("base64") } satisfies BobBundle;
    },
    Effect.mapError((error) => (asBobError(error) ? error : unavailable())),
  );
});
