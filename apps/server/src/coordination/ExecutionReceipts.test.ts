// oxlint-disable-next-line effecttsgo/node-builtin-import -- the test recomputes the receipt digest the same way.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { EnvironmentId, AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { type Project } from "@t3tools/contracts/project";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Bob from "./BobCoordination.ts";
import { digest } from "./ExecutionPolicy.ts";
import * as Publish from "./ExecutionPublish.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { makeExport } from "./ExecutionBundle.ts";
import type { RecordExecutionReceiptInput } from "@t3tools/contracts/bobCoordination";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as Receipts from "./ExecutionReceipts.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const projectAt = (workspaceRoot: string) =>
  Layer.mock(ProjectService.ProjectService)({
    getById: () => Effect.succeedSome({ workspaceRoot } as unknown as Project),
  });

it.effect.each([false, true])(
  "preserves terminal checkpoint evidence across restarts (reviewed publication %s)",
  (publishEnabled) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const process = yield* ProcessRunner.ProcessRunner;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const git = (args: ReadonlyArray<string>) =>
        process.run({ command: "git", args, cwd }).pipe(
          Effect.map((result) => {
            assert.equal(result.code, 0, result.stderr);
            return result.stdout.trim();
          }),
        );
      yield* git(["init", "-q", "-b", "main"]);
      yield* git(["config", "user.name", "Test"]);
      yield* git(["config", "user.email", "test@example.invalid"]);
      yield* git(["init", "-q", "--bare", `${cwd}/origin.git`]);
      yield* git(["remote", "add", "origin", `${cwd}/origin.git`]);
      yield* fs.writeFileString(`${cwd}/.gitignore`, "state.sqlite*\nt3-home/\norigin.git/\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-q", "-m", "base"]);
      const base = yield* git(["rev-parse", "HEAD"]);
      yield* git(["checkout", "-q", "-b", "BOB-82-work"]);
      yield* fs.writeFileString(`${cwd}/work.txt`, "terminal content\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-q", "-m", "terminal checkpoint"]);
      const commit = yield* git(["rev-parse", "HEAD"]);
      yield* git(["update-ref", "refs/t3code/checkpoints/test", commit]);
      const admission = {
        contractVersion: "1",
        requestId: "request",
        attemptId: "attempt",
        executionId: "execution",
        target: {
          environmentId: "mini",
          projectId: "project",
          repository: { integrationId: "forgegraph", repositoryId: "repo" },
        },
        thread: { environmentId: "mini", projectId: "project", threadId: "thread" },
      };
      const request = {
        contractVersion: "1",
        requestId: "request",
        attemptId: "attempt",
        itemId: "item",
        planId: "plan",
        planVersion: 1,
        issueSnapshotRef: "issue",
        target: admission.target,
        work: { title: "Work", instructions: "Do it.", acceptanceCriteria: ["Done"] },
        workspace: { baseRevision: base, branch: "BOB-82-work" },
        executionProfileId: "default",
      };
      const profile = {
        modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "question" },
        runtimeMode: "approval-required" as const,
        subjects: ["bob"],
        publication: publishEnabled
          ? {
              mode: "reviewed" as const,
              remoteUrl: `${cwd}/origin.git`,
              repository: admission.target.repository,
              branch: request.workspace.branch,
            }
          : { mode: "disabled" as const },
      };
      const forgeCalls = { push: 0, create: 0 };
      const expectedCalls = publishEnabled ? { push: 1, create: 1 } : { push: 0, create: 0 };
      const publishPort = Layer.effect(
        Publish.ExecutionPublishPort,
        Effect.map(ProcessRunner.ProcessRunner, (runner) => {
          let opened = false;
          return Publish.ExecutionPublishPort.of({
            git: (at, args, reason) => {
              assert.isTrue(publishEnabled);
              if (args[0] === "push") forgeCalls.push++;
              return Publish.runGit(runner)(at, args, reason);
            },
            findOpenPullRequest: () =>
              Effect.sync(() =>
                opened ? { number: 9, url: "https://git.example.invalid/9" } : null,
              ),
            defaultBranch: () => Effect.succeed("main"),
            createPullRequest: () =>
              Effect.sync(() => {
                forgeCalls.create++;
                opened = true;
              }),
          });
        }),
      );
      const bodies: Array<string> = [];
      let status = 503;
      const live = () =>
        Layer.effect(Receipts.ExecutionReceipts, Receipts.make(false)).pipe(
          Layer.provide(publishPort),
          Layer.provide(projectAt(cwd)),
          Layer.provideMerge(SqlitePersistence.layerFromPath(`${cwd}/state.sqlite`)),
          Layer.provideMerge(ServerConfig.ServerConfig.layerTest(cwd, `${cwd}/t3-home`)),
          Layer.provide(
            Layer.succeed(Bob.BobConfiguration, {
              read: Effect.succeed({
                projects: {
                  project: {
                    target: admission.target,
                    issueProject: {
                      integrationId: "issues",
                      workspaceId: "ws",
                      teamId: "team",
                      projectId: "project",
                    },
                  },
                },
                executionProfiles: { default: profile },
                receiptCoordinator: { baseUrl: "http://bob.invalid", authToken: "receipt-token" },
              }),
            }),
          ),
          Layer.provide(
            Layer.mock(Threads.ThreadManagementService)({
              delegatedTaskResultPending: () => Effect.succeed(false),
              getThreadRecords: () =>
                Effect.succeed({
                  runs: [
                    {
                      id: "run",
                      ordinal: 1,
                      status: "completed",
                      completedAt: DateTime.makeUnsafe("2026-10-10T00:00:00Z"),
                    },
                  ],
                  checkpoints: [
                    {
                      id: "checkpoint",
                      scopeId: "scope",
                      runId: "run",
                      status: "ready",
                      ref: "refs/t3code/checkpoints/test",
                    },
                  ],
                  checkpointScopes: [{ id: "scope", kind: "root_run", cwd }],
                  subagents: [],
                  providerThreads: [],
                  runtimeRequests: [],
                } as unknown as OrchestrationV2ThreadProjection),
            }),
          ),
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                bodies.push(
                  request.body._tag === "Uint8Array"
                    ? new TextDecoder().decode(request.body.body)
                    : "",
                );
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    Response.json(
                      {
                        contractVersion: "1",
                        eventId: `bob-terminal-${NodeCrypto.createHash("sha256").update("request").digest("hex")}`,
                        acceptedSequence: 1,
                      },
                      { status },
                    ),
                  ),
                );
              }),
            ),
          ),
        );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* Receipts.ExecutionReceipts;
        const sessions = yield* AuthSessions.make;
        yield* sessions.create({
          sessionId: AuthSessionId.make("controller-session"),
          subject: "bob",
          scopes: ["orchestration:read", "orchestration:operate", "source-control:write"],
          method: "bearer-access-token",
          client: {
            label: null,
            ipAddress: null,
            userAgent: null,
            deviceType: "unknown",
            os: null,
            browser: null,
          },
          issuedAt: yield* DateTime.now,
          expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00Z"),
        });
        const json = yield* encodeJson(admission);
        const requestJson = yield* encodeJson(request);
        yield* sql`INSERT INTO bob_execution_admissions (request_id,attempt_id,owner,request_json,launch_json,admission_json,run_id,launched,policy_digest,session_id) VALUES ('request','attempt','bob',${requestJson},'{}',${json},'run',1,${digest(profile)},'controller-session')`;
        yield* service.flush;
        const first = yield* sql<{
          payload_json: string;
          delivered: number;
        }>`SELECT * FROM bob_execution_receipts`;
        assert.equal(first[0]!.delivered, 0);
        assert.include(first[0]!.payload_json, commit);
        const payload = JSON.parse(first[0]!.payload_json) as RecordExecutionReceiptInput;
        assert.equal(payload.outcome, "succeeded");
        if (!publishEnabled) {
          assert.isUndefined(payload.publishedHead);
          assert.equal(payload.publishSkippedReason, "publication disabled by execution policy");
          const artifactDigest = payload.evidenceRefs
            .find((ref) => ref.startsWith("t3-private-candidate:sha256:"))
            ?.split(":")[2];
          assert.match(artifactDigest ?? "", /^[0-9a-f]{64}$/);
          const input = {
            contractVersion: "1" as const,
            requestId: request.requestId,
            attemptId: request.attemptId,
            executionId: admission.executionId,
            environmentId: "mini",
            audience: "verifier",
            repository: admission.target.repository,
            baseRevision: base,
            commitSha: commit,
            treeDigest: payload.sourceSnapshot.treeDigest,
          };
          let expiresAt = "2099-01-01T00:00:00Z";
          const send = yield* makeExport.pipe(
            Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(EnvironmentId.make("mini")),
            }),
            Effect.provideService(Bob.BobConfiguration, {
              read: Effect.sync(() => ({
                projects: {
                  project: {
                    target: admission.target,
                    issueProject: {
                      integrationId: "issues",
                      workspaceId: "ws",
                      teamId: "team",
                      projectId: "project",
                    },
                  },
                },
                executionProfiles: { default: profile },
                verifierGrants: [{ ...input, expiresAt, artifactDigest: artifactDigest! }],
              })),
            }),
          );
          assert.equal((yield* Effect.flip(send("bob", input))).code, "Forbidden");
          assert.equal(
            (yield* Effect.flip(send("verifier", { ...input, baseRevision: "a".repeat(40) }))).code,
            "Forbidden",
          );
          const exported = yield* send("verifier", input);
          assert.deepStrictEqual(yield* send("verifier", input), exported);
          const bytes = Buffer.from(exported.bundleBase64, "base64");
          const verifier = yield* fs.makeTempDirectoryScoped();
          const candidatePath = `${verifier}/candidate.bundle`;
          const basePath = `${verifier}/base.bundle`;
          yield* fs.writeFile(candidatePath, bytes);
          yield* git(["bundle", "create", basePath, "refs/heads/main"]);
          yield* git(["init", "-q", "--template=", verifier]);
          const beforeBase = yield* process.run({
            command: "git",
            cwd: verifier,
            args: ["bundle", "verify", candidatePath],
          });
          assert.notEqual(beforeBase.code, 0);
          yield* git(["-C", verifier, "bundle", "unbundle", basePath]);
          yield* git(["-C", verifier, "bundle", "unbundle", candidatePath]);
          yield* git(["-C", verifier, "checkout", "--quiet", "--detach", commit]);
          assert.equal(yield* fs.readFileString(`${verifier}/work.txt`), "terminal content\n");
          assert.equal(yield* git(["-C", verifier, "rev-parse", "HEAD"]), commit);
          assert.equal(
            NodeCrypto.createHash("sha256")
              .update("git-tree:" + (yield* git(["-C", verifier, "rev-parse", "HEAD^{tree}"])))
              .digest("hex"),
            input.treeDigest,
          );
          expiresAt = "1970-01-01T00:00:00Z";
          assert.equal((yield* Effect.flip(send("verifier", input))).code, "Forbidden");
          expiresAt = "2099-01-01T00:00:00Z";
          const server = yield* ServerConfig.ServerConfig;
          yield* fs.writeFileString(
            `${server.stateDir}/bob-candidates/${artifactDigest}.bundle`,
            "substituted",
          );
          assert.equal((yield* Effect.flip(send("verifier", input))).code, "CandidateMismatch");
        } else
          assert.deepStrictEqual(payload.publishedHead, {
            branch: "BOB-82-work",
            commitSha: commit,
            pullRequest: {
              repository: admission.target.repository,
              number: 9,
              url: "https://git.example.invalid/9",
            },
          });
        assert.deepStrictEqual(forgeCalls, expectedCalls);
        const config = yield* ServerConfig.ServerConfig;
        const bundles = yield* fs.readDirectory(`${config.stateDir}/bob-evidence`);
        assert.equal(bundles.length, 1);
        yield* git(["bundle", "verify", `${config.stateDir}/bob-evidence/${bundles[0]}`]);
        // Simulate a crash before outbox insertion with invalid pre-existing evidence.
        const bundlePath = `${config.stateDir}/bob-evidence/${bundles[0]}`;
        const savedBundle = yield* fs.readFile(bundlePath);
        yield* sql`DELETE FROM bob_execution_receipts`;
        yield* fs.writeFileString(bundlePath, "invalid bundle");
        yield* service.flush;
        assert.equal((yield* sql`SELECT * FROM bob_execution_receipts`).length, 0);
        assert.equal(bodies.length, 1);
        yield* fs.writeFile(bundlePath, savedBundle);
        yield* service.flush;
        assert.equal(bodies.length, 2);
        assert.equal(bodies[0], bodies[1]);
      }).pipe(Effect.provide(live()), Effect.scoped);
      // Rebuild the service and SQLite connection after the failed delivery.
      yield* Effect.gen(function* () {
        const service = yield* Receipts.ExecutionReceipts;
        const sql = yield* SqlClient.SqlClient;
        // The working tree changes after capture; retry must use the recorded snapshot.
        yield* fs.writeFileString(`${cwd}/work.txt`, "new unrelated content\n");
        status = 200;
        yield* service.flush;
        assert.equal(bodies.length, 3);
        assert.equal(bodies[0], bodies[2]);
        assert.equal(
          (yield* sql<{ delivered: number }>`SELECT delivered FROM bob_execution_receipts`)[0]!
            .delivered,
          1,
        );
        yield* service.flush;
        assert.equal(bodies.length, 3);
        // Rebuilding the receipt reused the stored publication: no second push or PR.
        assert.deepStrictEqual(forgeCalls, expectedCalls);
      }).pipe(Effect.provide(live()), Effect.scoped);
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect(
  "keeps an execution open while its question or background wait can start another run, then settles on that run",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const process = yield* ProcessRunner.ProcessRunner;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const git = (args: ReadonlyArray<string>) =>
        process.run({ command: "git", args, cwd }).pipe(
          Effect.map((result) => {
            assert.equal(result.code, 0, result.stderr);
            return result.stdout.trim();
          }),
        );
      yield* git(["init", "-q", "-b", "main"]);
      yield* git(["config", "user.name", "Test"]);
      yield* git(["config", "user.email", "test@example.invalid"]);
      yield* fs.writeFileString(`${cwd}/.gitignore`, "state.sqlite*\nt3-home/\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-q", "-m", "asked"]);
      const asked = yield* git(["rev-parse", "HEAD"]);
      yield* git(["update-ref", "refs/t3code/checkpoints/asked", asked]);
      yield* fs.writeFileString(`${cwd}/answer.txt`, "answered\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-q", "-m", "answered"]);
      const answered = yield* git(["rev-parse", "HEAD"]);
      yield* git(["update-ref", "refs/t3code/checkpoints/answered", answered]);

      const at = DateTime.makeUnsafe("2026-11-17T00:30:59Z");
      const question = (status: string, responseCapability: unknown) => ({
        id: "runtime-request:question",
        kind: "user_input",
        status,
        responseCapability,
        createdAt: at,
        resolvedAt: null,
      });
      const run = (id: string, ordinal: number, status: string) => ({
        id,
        ordinal,
        status,
        completedAt: status === "running" ? null : at,
      });
      const checkpoint = (runId: string, ref: string) => ({
        id: `checkpoint-${runId}`,
        scopeId: `scope-${runId}`,
        runId,
        status: "ready",
        ref,
      });
      const scope = (runId: string) => ({ id: `scope-${runId}`, kind: "root_run", cwd });
      // Codex asked asynchronously and ended its run: the question is still pending.
      const projections: Record<string, unknown> = {
        asked: {
          runs: [run("run-1", 1, "completed")],
          checkpoints: [checkpoint("run-1", "refs/t3code/checkpoints/asked")],
          checkpointScopes: [scope("run-1")],
          subagents: [],
          providerThreads: [],
          runtimeRequests: [question("pending", { type: "message" })],
        },
        // The provider can no longer take an answer, and a dev server left running wakes nobody:
        // the run's outcome is final.
        lost: {
          runs: [run("run-lost", 1, "completed")],
          checkpoints: [checkpoint("run-lost", "refs/t3code/checkpoints/asked")],
          checkpointScopes: [scope("run-lost")],
          subagents: [],
          providerThreads: [{ pendingBackgroundTasks: [{ taskId: "dev", kind: "command" }] }],
          runtimeRequests: [
            question("pending", { type: "not_resumable", reason: "provider restarted" }),
          ],
        },
      };
      // Claude ended its run after calling t3_background_wait.
      projections.waiting = {
        ...(projections.lost as object),
        runs: [run("run-1", 1, "completed")],
        checkpoints: [checkpoint("run-1", "refs/t3code/checkpoints/asked")],
        checkpointScopes: [scope("run-1")],
        runtimeRequests: [],
        providerThreads: [
          { pendingBackgroundTasks: [{ taskId: "checks", kind: "command", awaited: true }] },
        ],
      };
      projections.dropped = projections.waiting;
      const continuing = new Set<string>();
      const live = Layer.effect(Receipts.ExecutionReceipts, Receipts.make(false)).pipe(
        Layer.provide(
          Layer.succeed(
            Publish.ExecutionPublishPort,
            Publish.ExecutionPublishPort.of({
              git: () => Effect.die("no publication in this test"),
              findOpenPullRequest: () => Effect.die("no publication in this test"),
              defaultBranch: () => Effect.die("no publication in this test"),
              createPullRequest: () => Effect.die("no publication in this test"),
            }),
          ),
        ),
        Layer.provide(projectAt(cwd)),
        Layer.provideMerge(SqlitePersistence.layerFromPath(`${cwd}/state.sqlite`)),
        Layer.provideMerge(ServerConfig.ServerConfig.layerTest(cwd, `${cwd}/t3-home`)),
        Layer.provide(
          Layer.succeed(Bob.BobConfiguration, {
            read: Effect.succeed({
              projects: {},
              executionProfiles: {},
              receiptCoordinator: { baseUrl: "http://bob.invalid", authToken: "receipt-token" },
            }),
          }),
        ),
        Layer.provide(
          Layer.mock(Threads.ThreadManagementService)({
            getThreadRecords: (threadId) =>
              Effect.sync(() => projections[threadId] as OrchestrationV2ThreadProjection),
            delegatedTaskResultPending: (threadId) => Effect.sync(() => continuing.has(threadId)),
          }),
        ),
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(request, Response.json({}, { status: 503 })),
              ),
            ),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* Receipts.ExecutionReceipts;
        const admit = (requestId: string, threadId: string, runId: string) =>
          Effect.gen(function* () {
            const admission = yield* encodeJson({
              contractVersion: "1",
              requestId,
              attemptId: `attempt-${requestId}`,
              executionId: `execution-${requestId}`,
              target: {
                environmentId: "hetzner-bob",
                projectId: "project",
                repository: { integrationId: "forgegraph", repositoryId: "repo" },
              },
              thread: { environmentId: "hetzner-bob", projectId: "project", threadId },
            });
            // An unreadable request skips publication; this test is about terminality.
            yield* sql`INSERT INTO bob_execution_admissions (request_id,attempt_id,owner,request_json,launch_json,admission_json,run_id,launched) VALUES (${requestId},${`attempt-${requestId}`},'bob','{}','{}',${admission},${runId},1)`;
          });
        const receipt = (requestId: string) =>
          sql<{
            payload_json: string;
          }>`SELECT payload_json FROM bob_execution_receipts WHERE request_id=${requestId}`.pipe(
            Effect.map((rows) =>
              rows[0] ? (JSON.parse(rows[0].payload_json) as Record<string, any>) : undefined,
            ),
          );
        yield* admit("question", "asked", "run-1");
        yield* admit("lost", "lost", "run-lost");
        yield* admit("waiting", "waiting", "run-1");
        yield* admit("dropped", "dropped", "run-1");
        yield* service.flush;
        assert.isUndefined(yield* receipt("waiting"));
        assert.isUndefined(yield* receipt("dropped"));
        // T3 restarted: the wait is gone, and the run that continues it does not exist yet.
        projections.dropped = {
          ...(projections.dropped as object),
          runs: [
            {
              ...run("run-1", 1, "completed"),
              restartCancelledBackgroundWork: [{ kind: "shell", awaited: true }],
            },
          ],
          providerThreads: [],
        };
        continuing.add("dropped");
        yield* service.flush;
        assert.isUndefined(yield* receipt("dropped"));
        // The continuation was given up, so the awaited work never finished.
        continuing.delete("dropped");
        assert.isUndefined(yield* receipt("question"));
        assert.equal((yield* receipt("lost"))?.outcome, "succeeded");
        assert.equal((yield* receipt("lost"))?.sourceSnapshot.commitSha, asked);

        // The answer resolves the question and starts a follow-up run in the same thread.
        projections.asked = {
          ...(projections.asked as object),
          runs: [run("run-1", 1, "completed"), run("run-2", 2, "running")],
          subagents: [],
          providerThreads: [],
          runtimeRequests: [question("resolved", { type: "message" })],
        };
        yield* service.flush;
        assert.isUndefined(yield* receipt("question"));

        assert.equal((yield* receipt("dropped"))?.outcome, "failed");
        assert.isUndefined(yield* receipt("waiting"));

        projections.waiting = projections.asked = {
          runs: [run("run-1", 1, "completed"), run("run-2", 2, "completed")],
          checkpoints: [
            checkpoint("run-1", "refs/t3code/checkpoints/asked"),
            checkpoint("run-2", "refs/t3code/checkpoints/answered"),
          ],
          checkpointScopes: [scope("run-1"), scope("run-2")],
          subagents: [],
          providerThreads: [],
          runtimeRequests: [question("resolved", { type: "message" })],
        };
        yield* service.flush;
        const settled = yield* receipt("question");
        assert.equal(settled?.outcome, "succeeded");
        assert.equal(settled?.sourceSnapshot.commitSha, answered);
        assert.equal((yield* receipt("waiting"))?.sourceSnapshot.commitSha, answered);
      }).pipe(Effect.provide(live), Effect.scoped);
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);

it.effect.each([
  { status: "failed", expected: "failed", label: "reports failed" },
  { status: "cancelled", expected: "cancelled", label: "reports cancelled" },
  { status: "interrupted", expected: "cancelled", label: "requires a committed cancel" },
  { status: "completed", expected: null, label: "sends nothing" },
] as const)("run $status before any checkpoint $label", ({ status, expected }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const process = yield* ProcessRunner.ProcessRunner;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const git = (args: ReadonlyArray<string>) =>
      process.run({ command: "git", args, cwd }).pipe(
        Effect.map((result) => {
          assert.equal(result.code, 0, result.stderr);
          return result.stdout.trim();
        }),
      );
    yield* git(["init", "-q", "-b", "main"]);
    yield* git(["config", "user.name", "Test"]);
    yield* git(["config", "user.email", "test@example.invalid"]);
    yield* fs.writeFileString(`${cwd}/.gitignore`, "state.sqlite*\nt3-home/\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-q", "-m", "base"]);
    const base = yield* git(["rev-parse", "HEAD"]);
    const tree = yield* git(["rev-parse", "HEAD^{tree}"]);
    const admission = {
      contractVersion: "1",
      requestId: "request",
      attemptId: "attempt",
      executionId: "execution",
      target: {
        environmentId: "mini",
        projectId: "project",
        repository: { integrationId: "forgegraph", repositoryId: "repo" },
      },
      thread: { environmentId: "mini", projectId: "project", threadId: "thread" },
    };
    const request = {
      contractVersion: "1",
      requestId: "request",
      attemptId: "attempt",
      itemId: "item",
      planId: "plan",
      planVersion: 1,
      issueSnapshotRef: "issue",
      target: admission.target,
      work: { title: "Work", instructions: "Do it.", acceptanceCriteria: ["Done"] },
      workspace: { baseRevision: base, branch: "BOB-82-work" },
      executionProfileId: "default",
    };
    const publishCalls: Array<ReadonlyArray<string>> = [];
    const bodies: Array<string> = [];
    const accepted = new Set<string>();
    const live = Layer.effect(Receipts.ExecutionReceipts, Receipts.make(false)).pipe(
      Layer.provide(
        Layer.mock(Publish.ExecutionPublishPort)({
          git: (_at, args) =>
            Effect.sync(() => {
              publishCalls.push(args);
              return "";
            }),
        }),
      ),
      Layer.provide(projectAt(cwd)),
      Layer.provideMerge(SqlitePersistence.layerFromPath(`${cwd}/state.sqlite`)),
      Layer.provideMerge(ServerConfig.ServerConfig.layerTest(cwd, `${cwd}/t3-home`)),
      Layer.provide(
        Layer.succeed(Bob.BobConfiguration, {
          read: Effect.succeed({
            projects: {},
            executionProfiles: {},
            receiptCoordinator: { baseUrl: "http://bob.invalid", authToken: "receipt-token" },
          }),
        }),
      ),
      Layer.provide(
        Layer.mock(Threads.ThreadManagementService)({
          delegatedTaskResultPending: () => Effect.succeed(false),
          hasAcceptedReceipt: (id) => Effect.succeed(accepted.has(id)),
          getThreadRecords: () =>
            Effect.succeed({
              // Workspace preparation failed: no worktree, no checkpoint.
              runs: [
                { id: "run", status, completedAt: DateTime.makeUnsafe("2026-10-10T00:00:00Z") },
              ],
              checkpoints: [],
              checkpointScopes: [],
              providerTurns: [],
              turnItems: [{ type: "run_interrupt_result", runId: "run", status: "interrupted" }],
              subagents: [],
              providerThreads: [],
              runtimeRequests: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            bodies.push(
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
            );
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  contractVersion: "1",
                  eventId: `bob-terminal-${NodeCrypto.createHash("sha256").update("request").digest("hex")}`,
                  acceptedSequence: 1,
                }),
              ),
            );
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* Receipts.ExecutionReceipts;
      yield* sql`INSERT INTO bob_execution_admissions (request_id,attempt_id,owner,request_json,launch_json,admission_json,run_id,launched) VALUES ('request','attempt','bob',${yield* encodeJson(request)},'{}',${yield* encodeJson(admission)},'run',1)`;
      if (status === "interrupted") {
        yield* sql`INSERT INTO bob_execution_controls (command_id,request_id,action,run_id,fingerprint)
                   VALUES ('cancel','request','cancel','run','pending')`;
        yield* service.flush;
        assert.equal((yield* sql`SELECT * FROM bob_execution_receipts`).length, 0);
        accepted.add("bob-control-" + digest(["bob", "cancel"]));
      }
      yield* service.flush;
      yield* service.flush;
      const rows = yield* sql<{
        payload_json: string;
        delivered: number;
      }>`SELECT * FROM bob_execution_receipts`;
      assert.deepStrictEqual(publishCalls, []);
      if (expected === null) {
        assert.equal(rows.length, 0);
        assert.equal(bodies.length, 0);
        return;
      }
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.delivered, 1);
      assert.equal(bodies.length, 1);
      const payload = JSON.parse(rows[0]!.payload_json) as Record<string, any>;
      assert.equal(payload.outcome, expected);
      assert.deepStrictEqual(payload.sourceSnapshot, {
        repository: admission.target.repository,
        commitSha: base,
        treeDigest: NodeCrypto.createHash("sha256").update(`git-tree:${tree}`).digest("hex"),
        dirty: false,
      });
      assert.isUndefined(payload.publishedHead);
      assert.equal(payload.publishSkippedReason, "run ended before a checkpoint existed");
      assert.deepStrictEqual(payload.evidenceRefs, []);
      assert.equal(
        payload.eventId,
        `bob-terminal-${NodeCrypto.createHash("sha256").update("request").digest("hex")}`,
      );
    }).pipe(Effect.provide(live), Effect.scoped);
  }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);
