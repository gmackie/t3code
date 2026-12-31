import {
  bobOperationSchemas,
  BobExecutionAdmission,
  BobExecutionRequest,
} from "@t3tools/contracts/bobContract";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- receipt ids are synchronous sha256 digests of request ids.
import * as NodeCrypto from "node:crypto";
import { type OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BobCoordinationError,
  type RecordExecutionReceiptInput,
} from "@t3tools/contracts/bobCoordination";
import { delegatedTaskProgress } from "@t3tools/provider-core/server/subagentProjection";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Bob from "./BobCoordination.ts";
import * as BuilderEvidence from "./BuilderEvidence.ts";
import { makeLatestControl, makeHeldAnswer } from "./ExecutionControls.ts";
import { boundToProject, digest, makeSessionCheck } from "./ExecutionPolicy.ts";
import * as ExecutionBundle from "./ExecutionBundle.ts";
import * as ExecutionPublish from "./ExecutionPublish.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerConfig from "../config.ts";

const receiptSchema = bobOperationSchemas.get("RecordExecutionReceipt")!;
const ReceiptPayloadJson = Schema.fromJsonString(receiptSchema.input);
const decodeAdmissionJson = Schema.decodeEffect(Schema.fromJsonString(BobExecutionAdmission));
const encodeReceiptPayloadJson = Schema.encodeUnknownEffect(ReceiptPayloadJson);
const decodeReceiptPayloadJson = Schema.decodeEffect(ReceiptPayloadJson);
const decodeReceiptAck = Schema.decodeEffect(receiptSchema.output);
const decodeRequestJson = Schema.decodeEffect(Schema.fromJsonString(BobExecutionRequest));
const PublishResultJson = Schema.fromJsonString(ExecutionPublish.PublishResult);
const decodePublishResultJson = Schema.decodeEffect(PublishResultJson);
const encodePublishResultJson = Schema.encodeEffect(PublishResultJson);

/**
 * A question the agent is still waiting on. Runtime requests are never userOnly
 * (secret and link cards are turn items), so Bob's coordinator can answer any of
 * these unless the provider can no longer take the answer.
 */
const awaitsAnswer = (request: OrchestrationV2RuntimeRequest) =>
  request.status === "pending" &&
  request.kind === "user_input" &&
  request.responseCapability.type !== "not_resumable";

interface Row {
  readonly session_id: string | null;
  readonly owner: string;
  readonly policy_digest: string | null;
  readonly request_id: string;
  readonly admission_json: string;
  readonly request_json: string;
  readonly run_id: string;
}
interface Outbox {
  readonly request_id: string;
  readonly payload_json: string;
}
export class ExecutionReceipts extends Context.Service<
  ExecutionReceipts,
  { readonly flush: Effect.Effect<void, BobCoordinationError> }
>()("t3/coordination/ExecutionReceipts") {}
export const make = Effect.fn("ExecutionReceipts.make")(function* (startWorkers = true) {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const process = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const server = yield* ServerConfig.ServerConfig;
  const config = yield* Bob.BobConfiguration;
  const http = yield* HttpClient.HttpClient;
  const publishPort = yield* ExecutionPublish.ExecutionPublishPort;
  const checkSession = yield* makeSessionCheck;
  const latestControl = yield* makeLatestControl;
  const heldAnswer = yield* makeHeldAnswer;
  const mutex = yield* Semaphore.make(1);
  const unavailable = () =>
    new BobCoordinationError({
      code: "ReceiptPending",
      status: 503,
      message: "Execution evidence is pending reconciliation.",
    });
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    process
      .run({
        command: "git",
        args: ["--no-optional-locks", ...args],
        cwd,
        timeout: "15 seconds",
        maxOutputBytes: 4096,
      })
      .pipe(
        Effect.flatMap((result) =>
          result.code === 0 && !result.stdoutTruncated
            ? Effect.succeed(result.stdout.trim())
            : Effect.fail(unavailable()),
        ),
      );
  // Published once per request: receipt rebuilds reuse the stored result, so a
  // retry never pushes again or opens a second pull request.
  const publication = Effect.fn("ExecutionReceipts.publication")(function* (row: Row, cwd: string) {
    const stored = yield* sql<{
      readonly result_json: string;
    }>`SELECT result_json FROM bob_execution_publications WHERE request_id=${row.request_id}`;
    if (stored[0]) return yield* decodePublishResultJson(stored[0].result_json);
    const result = yield* decodeRequestJson(row.request_json).pipe(
      Effect.flatMap((request) =>
        Effect.gen(function* () {
          const settings = yield* config.read;
          const profile = settings.executionProfiles[request.executionProfileId];
          if (
            !profile?.subjects?.includes(row.owner) ||
            !boundToProject(settings, request) ||
            digest(profile) !== row.policy_digest ||
            profile.publication?.mode !== "reviewed"
          )
            return { publishSkippedReason: "publication disabled by execution policy" };
          if (!(yield* Effect.isSuccess(checkSession(row.owner, row.session_id, true))))
            return { publishSkippedReason: "publication grant revoked" };
          return yield* ExecutionPublish.publish({
            grant: profile.publication,
            cwd,
            branch: request.workspace.branch,
            baseRevision: request.workspace.baseRevision,
            title: request.work.title,
            acceptanceCriteria: request.work.acceptanceCriteria,
            itemId: request.itemId,
            repository: request.target.repository,
          });
        }),
      ),
      Effect.orElseSucceed((): ExecutionPublish.PublishResult => ({
        publishSkippedReason: "execution request unavailable",
      })),
      Effect.provideService(ExecutionPublish.ExecutionPublishPort, publishPort),
    );
    yield* sql`INSERT OR IGNORE INTO bob_execution_publications (request_id,result_json) VALUES (${row.request_id},${yield* encodePublishResultJson(result)})`;
    return result;
  });
  const capture = Effect.fn("ExecutionReceipts.capture")(function* (row: Row) {
    const admission = yield* decodeAdmissionJson(row.admission_json);
    const threadId = ThreadId.make(admission.thread.threadId);
    const projection = yield* threads.getThreadRecords(threadId, [
      "runs",
      "subagents",
      "providerThreads",
      "checkpoints",
      "checkpointScopes",
      "runtimeRequests",
    ]);
    // An agent can ask a question and end its run (Codex asks asynchronously). The
    // execution is still open while that question can be answered: the answer starts
    // a follow-up run in this thread, which then carries the outcome.
    if (projection.runtimeRequests.some(awaitsAnswer)) return;
    if (yield* heldAnswer(row, threadId, projection.runs)) return;
    if (!projection.runs.some((run) => run.id === row.run_id)) return;
    // An agent can also end its run to wait for background work that wakes it again. Bob
    // closes the item on the first receipt, so hold it like a delegated task's result.
    const { state, resultRun: run } = delegatedTaskProgress(
      { ...projection, messages: [] },
      { unsettled: true },
    );
    if (state !== "result_available" || run === undefined) return;
    // A T3 restart ends that background work before the run that continues it exists.
    if (yield* threads.delegatedTaskResultPending(threadId)) return;
    if (!run.completedAt) return;
    // Recovery deliberately keeps an interrupted worktree setup retryable for
    // an interactive user. Bob must never retry that setup in the base checkout.
    const interruption =
      run.status === "interrupted" ? yield* latestControl(row, run.id) : undefined;
    const unbound =
      interruption?.action !== "cancel" &&
      run.status === "interrupted" &&
      run.id === row.run_id &&
      run.workspacePreparation?.type === "worktree" &&
      projection.thread.worktreePath === null;
    // Other interrupts can resume until Stop is confirmed.
    if (run.status === "interrupted" && !unbound) {
      if (interruption?.action !== "cancel") return;
      const { turnItems, providerTurns } = yield* threads.getThreadRecords(
        threadId,
        ["turnItems", "providerTurns"],
        {
          turnItemRunIds: [run.id],
          turnItemTypes: ["run_interrupt_result"],
          runningProviderTurnsOnly: true,
        },
      );
      if (
        providerTurns.length ||
        !turnItems.some(
          (item) => item.type === "run_interrupt_result" && item.status === "interrupted",
        )
      )
        return;
    } else if (!unbound && !["completed", "failed", "cancelled"].includes(run.status)) return;
    const checkpoint = projection.checkpoints.find(
      (checkpoint) =>
        checkpoint.runId === run.id &&
        checkpoint.status === "ready" &&
        projection.checkpointScopes.some(
          (scope) => scope.id === checkpoint.scopeId && scope.kind === "root_run",
        ),
    );
    // Awaited work that was lost and not continued left the run unfinished.
    let outcome: RecordExecutionReceiptInput["outcome"] = unbound
      ? "failed"
      : run.status === "cancelled" || run.status === "interrupted"
        ? "cancelled"
        : runOutcome(run) === "completed"
          ? "succeeded"
          : "failed";
    // Never substitute the current working tree for the immutable terminal checkpoint,
    // and never claim success without one. A run that failed or was cancelled before
    // any checkpoint existed (e.g. workspace preparation failed) reports the request's
    // base revision, resolved in the project's repository where the worktree would start.
    if (!checkpoint && outcome === "succeeded") return;
    const scope = checkpoint
      ? projection.checkpointScopes.find((scope) => scope.id === checkpoint.scopeId)!
      : undefined;
    const cwd =
      scope?.cwd ??
      (yield* projects
        .getById(ProjectId.make(admission.target.projectId))
        .pipe(Effect.flatMap(Effect.fromOption), Effect.mapError(unavailable))).workspaceRoot;
    const revision =
      checkpoint?.ref ?? (yield* decodeRequestJson(row.request_json)).workspace.baseRevision;
    const commitSha = yield* git(cwd, ["rev-parse", "--verify", `${revision}^{commit}`]);
    const treeOid = yield* git(cwd, ["rev-parse", "--verify", `${commitSha}^{tree}`]);
    if (!/^[a-f0-9]{40}$/.test(commitSha) || !/^[a-f0-9]{40}$/.test(treeOid))
      return yield* unavailable();
    const treeDigest = NodeCrypto.createHash("sha256").update(`git-tree:${treeOid}`).digest("hex");
    const evidenceId = NodeCrypto.createHash("sha256").update(row.request_id).digest("hex");
    if (
      outcome === "succeeded" &&
      !(yield* BuilderEvidence.valid(sql, row.request_id, commitSha, (args) => git(cwd, args)))
    )
      outcome = "failed";
    // Publishing never fails the receipt; its outcome stays the run's outcome.
    const published = outcome === "succeeded" ? yield* publication(row, cwd) : {};
    const receipt: RecordExecutionReceiptInput = {
      contractVersion: "1",
      eventId: `bob-terminal-${NodeCrypto.createHash("sha256").update(row.request_id).digest("hex")}`,
      environmentId: admission.target.environmentId,
      executionId: admission.executionId,
      attemptId: admission.attemptId,
      sequence: 1,
      occurredAt: DateTime.formatIso(run.completedAt),
      outcome,
      thread: admission.thread,
      sourceSnapshot: {
        repository: admission.target.repository,
        commitSha,
        treeDigest,
        dirty: false,
      },
      evidenceRefs: checkpoint ? [`t3-checkpoint:${evidenceId}`] : [],
      ...(checkpoint
        ? published
        : { publishSkippedReason: "run ended before a checkpoint existed" }),
    };
    const payloadJson = yield* encodeReceiptPayloadJson(receipt);
    // Without a checkpoint there is no run output to preserve.
    if (!checkpoint) {
      yield* sql`INSERT OR IGNORE INTO bob_execution_receipts (request_id,payload_json) VALUES (${row.request_id},${payloadJson})`;
      return;
    }
    // The checkpoint is a Git commit, including any captured worktree changes.
    // Preserve it locally before recording a receipt; it is not PR-head evidence.
    const directory = `${server.stateDir}/bob-evidence`;
    yield* fs.makeDirectory(directory, { recursive: true });
    const bundlePath = `${directory}/${NodeCrypto.createHash("sha256").update(row.request_id).digest("hex")}.bundle`;
    if (!(yield* fs.exists(bundlePath))) {
      const temporaryPath = `${bundlePath}.tmp`;
      yield* fs.remove(temporaryPath, { force: true });
      const result = yield* process.run({
        command: "git",
        args: ["bundle", "create", temporaryPath, checkpoint.ref],
        cwd,
        timeout: "30 seconds",
        maxOutputBytes: 4096,
      });
      if (result.code !== 0) return yield* unavailable();
      const heads = yield* git(cwd, ["bundle", "list-heads", temporaryPath]);
      if (!heads.startsWith(`${commitSha} `)) return yield* unavailable();
      yield* fs.rename(temporaryPath, bundlePath);
    }
    // A crash may leave a bundle before its outbox row. Verify that existing
    // evidence still matches the checkpoint before recording the receipt.
    const preservedHeads = yield* git(cwd, ["bundle", "list-heads", bundlePath]);
    if (!preservedHeads.split("\n").some((head) => head.startsWith(`${commitSha} `)))
      return yield* unavailable();
    const candidateRef =
      outcome === "succeeded" && !receipt.publishedHead
        ? yield* decodeRequestJson(row.request_json).pipe(
            Effect.flatMap((request) =>
              ExecutionBundle.prepare({
                fs,
                runner: process,
                stateDir: server.stateDir,
                bundlePath,
                baseRevision: request.workspace.baseRevision,
                commitSha,
              }),
            ),
            // A large or unrelated history cannot be sent. Preserve the private checkpoint regardless.
            Effect.orElseSucceed(() => null),
          )
        : null;
    const finalPayload = candidateRef
      ? yield* encodeReceiptPayloadJson({
          ...receipt,
          evidenceRefs: [...receipt.evidenceRefs, candidateRef],
        })
      : payloadJson;
    yield* sql`INSERT OR IGNORE INTO bob_execution_receipts (request_id,payload_json) VALUES (${row.request_id},${finalPayload})`;
  });
  const reconcile = Effect.fn("ExecutionReceipts.reconcile")(
    function* (threadId: string | null = null) {
      const settings = yield* config.read;

      // Match by thread: a follow-up run or an answered question also settles the execution.
      const rows =
        yield* sql<Row>`SELECT a.request_id,a.owner,a.session_id,a.policy_digest,a.admission_json,a.request_json,a.run_id FROM bob_execution_admissions a LEFT JOIN bob_execution_receipts r ON a.request_id=r.request_id WHERE a.launched=1 AND a.run_id IS NOT NULL AND r.request_id IS NULL AND (${threadId} IS NULL OR json_extract(a.admission_json,'$.thread.threadId')=${threadId})`;
      yield* Effect.forEach(
        rows,
        (row) =>
          // A read-only coordinator can collect private receipts over status.
          // Explicit publication still requires an enabled receipt coordinator.
          (settings.receiptCoordinator
            ? capture(row)
            : decodeRequestJson(row.request_json).pipe(
                Effect.flatMap((request) =>
                  settings.executionProfiles[request.executionProfileId]?.publication?.mode ===
                  "disabled"
                    ? capture(row)
                    : Effect.void,
                ),
              )
          ).pipe(
            Effect.catch(() =>
              Effect.logWarning("Bob terminal checkpoint is not yet available for reconciliation."),
            ),
          ),
        { discard: true },
      );
      if (!settings.receiptCoordinator) return;
      const pending =
        yield* sql<Outbox>`SELECT request_id,payload_json FROM bob_execution_receipts WHERE delivered=0`;
      yield* Effect.forEach(
        pending,
        (row) =>
          Effect.gen(function* () {
            const payload = yield* decodeReceiptPayloadJson(row.payload_json);
            const base = yield* Effect.try({
              try: () => new URL(settings.receiptCoordinator!.baseUrl),
              catch: () => unavailable(),
            });
            if (base.username || base.password || !["http:", "https:"].includes(base.protocol))
              return yield* unavailable();
            const response = yield* HttpClientRequest.post(
              new URL(receiptSchema.path, base).toString(),
            ).pipe(
              HttpClientRequest.setHeader(
                "authorization",
                `Bearer ${settings.receiptCoordinator!.authToken}`,
              ),
              HttpClientRequest.bodyJson(payload),
              Effect.flatMap(http.execute),
            );
            if (response.status !== 200) return yield* unavailable();
            const ack = (yield* decodeReceiptAck(yield* response.json)) as {
              eventId: string;
              acceptedSequence: number;
            };
            const receipt = payload as RecordExecutionReceiptInput;
            if (ack.eventId !== receipt.eventId || ack.acceptedSequence !== receipt.sequence)
              return yield* unavailable();
            yield* sql`UPDATE bob_execution_receipts SET delivered=1 WHERE request_id=${row.request_id}`;
          }).pipe(
            Effect.timeout("15 seconds"),
            Effect.catch(() =>
              Effect.logWarning("Bob terminal receipt remains in the durable outbox."),
            ),
          ),
        { discard: true },
      );
    },
    (effect, _threadId?: string | null) => effect.pipe(Effect.mapError(unavailable)),
  );
  const safeFlush = (threadId: string | null = null) =>
    mutex
      .withPermits(1)(reconcile(threadId))
      .pipe(Effect.catch(() => Effect.logWarning("Bob receipt reconciliation is pending.")));
  // Subscribe before the initial sweep so terminal/checkpoint events cannot be lost.
  if (startWorkers) {
    yield* Effect.forkScoped(
      threads.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" ||
            event.type === "checkpoint.captured" ||
            event.type === "runtime-request.updated",
        ),
        Stream.runForEach((event) => safeFlush(event.threadId)),
        Effect.catch(() =>
          Effect.logWarning(
            "Bob receipt event subscription stopped; outbox retries remain active.",
          ),
        ),
      ),
    );
    yield* Effect.forkScoped(safeFlush().pipe(Effect.repeat(Schedule.spaced("30 seconds"))));
  }
  return ExecutionReceipts.of({ flush: mutex.withPermits(1)(reconcile()) });
});
export const layer = Layer.effect(ExecutionReceipts, make());
