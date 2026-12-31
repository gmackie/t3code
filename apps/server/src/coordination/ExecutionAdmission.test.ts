import { BobExecutionAdmission } from "@t3tools/contracts/bobContract";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as DateTime from "effect/DateTime";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as Settings from "../serverSettings.ts";
import * as Bob from "./BobCoordination.ts";
import * as Admission from "./ExecutionAdmission.ts";

const decodeAdmissionJson = Schema.decodeEffect(Schema.fromJsonString(BobExecutionAdmission));

const target = {
  environmentId: "mini",
  projectId: "project",
  repository: { integrationId: "forgegraph", repositoryId: "repo" },
};
const request = {
  contractVersion: "1",
  requestId: "request-1",
  attemptId: "attempt-1",
  itemId: "item-1",
  planId: "plan-1",
  planVersion: 1,
  issueSnapshotRef: "snapshot-1",
  target,
  work: {
    title: "Implement issue",
    instructions: "Do the work",
    acceptanceCriteria: ["Tests pass"],
  },
  workspace: { baseRevision: "a".repeat(40), branch: "BOB-46-test" },
  executionProfileId: "default",
};
const config = {
  projects: {
    project: {
      target,
      issueProject: {
        integrationId: "kanbanger",
        workspaceId: "workspace",
        teamId: "team",
        projectId: "issues",
      },
    },
  },
  executionProfiles: {
    default: {
      modelSelection: { instanceId: ProviderInstanceId.make("devReplay"), model: "question" },
      runtimeMode: "approval-required" as const,
      subjects: ["bob"],
      publication: { mode: "disabled" as const },
    },
  },
};
const sessionId = AuthSessionId.make("controller-session");
const seedSession = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects (project_id,title,workspace_root,scripts_json,created_at,updated_at)
              VALUES ('project','Test','/checkout','[]','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`;
  const sessions = yield* AuthSessions.make;
  yield* sessions.create({
    sessionId,
    subject: "bob",
    scopes: ["orchestration:read", "orchestration:operate"],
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
});
const runtime = Layer.mergeAll(
  ServerConfig.ServerConfig.layerTest(".", { prefix: "bob-admission-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
  Settings.layerTest({
    providerInstances: {
      [ProviderInstanceId.make("devReplay")]: {
        driver: ProviderDriverKind.make("acpRegistry"),
        config: {
          source: "local",
          commandPath: process.execPath,
          commandArgs: [new URL("../../scripts/dev-replay-agent.ts", import.meta.url).pathname],
        },
      },
    },
  }),
  Layer.mock(Threads.ThreadManagementService)({}),
  Layer.mock(ProcessRunner.ProcessRunner)({
    run: () => Effect.succeed({ code: 0, stdout: "" } as ProcessRunner.ProcessRunOutput),
  }),
  NodeServices.layer,
);
const dependencies = Layer.mergeAll(
  runtime,
  SqlitePersistence.layerMemory,
  Layer.succeed(Bob.BobConfiguration, { read: Effect.succeed(config) }),
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("mini")),
  }),
);

it.effect(
  "persists admission before launch failure and recovers the same IDs through lookup",
  () => {
    const launches: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const live = Admission.layer.pipe(
      Layer.provideMerge(dependencies),
      Layer.provide(
        Layer.mock(ThreadLaunch.ThreadLaunchService)({
          launch: (input) => {
            launches.push(input);
            if (launches.length === 1)
              return Effect.fail(
                new ThreadLaunch.ThreadLaunchError({
                  operation: "create-thread",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  cause: "interrupted",
                }),
              );
            return Effect.succeed({
              threadId: input.threadId!,
              projection: { runs: [] } as unknown as OrchestrationV2ThreadProjection,
              resumed: true,
            });
          },
        }),
      ),
    );
    return Effect.gen(function* () {
      const service = yield* Admission.ExecutionAdmission;
      const sql = yield* SqlClient.SqlClient;
      yield* seedSession;
      const first = yield* Effect.exit(
        service.submit("bob", request, request.requestId, sessionId),
      );
      assert.isTrue(Exit.isFailure(first));
      const rows = yield* sql<{
        admission_json: string;
        launched: number;
      }>`SELECT admission_json,launched FROM bob_execution_admissions`;
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.launched, 0);
      const lookup = { contractVersion: "1", environmentId: "mini", requestId: request.requestId };
      const status = yield* service.status("bob", lookup);
      assert.equal(status.state, "admitted");
      assert.equal(status.launched, false);
      assert.equal(launches.length, 1);
      assert.equal((yield* Effect.flip(service.status("other", lookup))).code, "Forbidden");
      assert.equal(
        (yield* Effect.flip(service.status("bob", { ...lookup, requestId: "absent" }))).code,
        "NotFound",
      );
      assert.equal(
        (yield* Effect.flip(service.status("bob", { ...lookup, environmentId: "other" }))).code,
        "TargetMismatch",
      );
      const recovered = yield* service.find("bob", {
        contractVersion: "1",
        requestId: request.requestId,
        environmentId: "mini",
      });
      assert.equal(recovered.thread.threadId, launches[0]!.threadId);
      assert.equal(launches[1]!.commandId, launches[0]!.commandId);
      assert.deepEqual(recovered, yield* decodeAdmissionJson(rows[0]!.admission_json));
      assert.deepEqual(
        yield* service.submit("bob", request, request.requestId, sessionId),
        recovered,
      );
      assert.equal(launches.length, 2);
      const conflict = yield* Effect.exit(
        service.submit(
          "bob",
          { ...request, work: { ...request.work, title: "Changed scope" } },
          request.requestId,
          sessionId,
        ),
      );
      assert.isTrue(Exit.isFailure(conflict));
      const otherAttempt = yield* Effect.exit(
        service.submit("bob", { ...request, requestId: "request-2" }, "request-2", sessionId),
      );
      assert.isTrue(Exit.isFailure(otherAttempt));
      const hidden = yield* Effect.exit(
        service.find("other", {
          contractVersion: "1",
          requestId: request.requestId,
          environmentId: "mini",
        }),
      );
      assert.isTrue(Exit.isFailure(hidden));
      assert.equal(launches.length, 2);
    }).pipe(Effect.provide(live));
  },
);

it.effect("rejects invalid keys and unconfigured targets before writing or launching", () => {
  let launches = 0;
  const live = Admission.layer.pipe(
    Layer.provideMerge(dependencies),
    Layer.provide(
      Layer.mock(ThreadLaunch.ThreadLaunchService)({
        launch: () => {
          launches++;
          return Effect.die("unexpected launch");
        },
      }),
    ),
  );
  return Effect.gen(function* () {
    const service = yield* Admission.ExecutionAdmission;
    const sql = yield* SqlClient.SqlClient;
    yield* seedSession;
    const result = yield* service.profile("bob", {
      contractVersion: "1",
      environmentId: "mini",
      executionProfileId: "default",
      target,
    });
    assert.deepStrictEqual(result.target, target);
    const query = { contractVersion: "1", environmentId: "mini", executionProfileId: "default" };
    assert.equal(
      (yield* Effect.flip(
        service.profile("bob", { ...query, target: { ...target, projectId: "missing" } }),
      )).code,
      "Forbidden",
    );
    assert.equal(
      (yield* Effect.flip(
        service.profile("bob", {
          ...query,
          target: { ...target, repository: { ...target.repository, repositoryId: "other" } },
        }),
      )).code,
      "Forbidden",
    );
    assert.match(result.storeId, /^[a-f0-9]{32}$/);
    assert.match(result.policyDigest, /^[a-f0-9]{64}$/);
    assert.equal(result.publication, "disabled");
    assert.equal(
      (yield* Effect.flip(service.submit("bob", request, request.requestId, sessionId, "wrong")))
        .code,
      "PolicyChanged",
    );
    const sessions = yield* AuthSessions.make;
    yield* sessions.revoke({ sessionId, revokedAt: yield* DateTime.now });
    assert.equal(
      (yield* Effect.flip(service.submit("bob", request, request.requestId, sessionId))).code,
      "Forbidden",
    );
    for (const [input, key] of [
      [request, "wrong"],
      [{ ...request, target: { ...target, environmentId: "bob" } }, request.requestId],
      [{ ...request, actor: "admin" }, request.requestId],
    ] as const) {
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(service.submit("bob", input, key, sessionId))),
      );
    }
    assert.equal((yield* sql`SELECT * FROM bob_execution_admissions`).length, 0);
    assert.equal(launches, 0);
  }).pipe(Effect.provide(live));
});

it.effect("recovers persisted admission after closing and reopening the SQLite database", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped();
    const inputs: Array<ThreadLaunch.ThreadLaunchInput> = [];
    let failLaunch = true;
    let revoked = false;
    const live = () =>
      Admission.layer.pipe(
        Layer.provide(runtime),
        Layer.provideMerge(SqlitePersistence.layerFromPath(`${directory}/state.sqlite`)),
        Layer.provide(
          Layer.succeed(Bob.BobConfiguration, {
            read: Effect.sync(() =>
              revoked
                ? {
                    ...config,
                    executionProfiles: {
                      default: { ...config.executionProfiles.default, subjects: [] },
                    },
                  }
                : config,
            ),
          }),
        ),
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("mini")),
          }),
        ),
        Layer.provide(
          Layer.mock(ThreadLaunch.ThreadLaunchService)({
            launch: (input) => {
              inputs.push(input);
              if (failLaunch)
                return Effect.fail(
                  new ThreadLaunch.ThreadLaunchError({
                    operation: "create-thread",
                    commandId: input.commandId,
                    projectId: input.projectId,
                    cause: "simulated crash",
                  }),
                );
              return Effect.succeed({
                threadId: input.threadId!,
                projection: { runs: [] } as unknown as OrchestrationV2ThreadProjection,
                resumed: true,
              });
            },
          }),
        ),
      );
    const stored = yield* Effect.gen(function* () {
      yield* seedSession;
      const service = yield* Admission.ExecutionAdmission;
      assert.isTrue(
        Exit.isFailure(
          yield* Effect.exit(service.submit("bob", request, request.requestId, sessionId)),
        ),
      );
      const sql = yield* SqlClient.SqlClient;
      return (yield* sql<{
        admission_json: string;
      }>`SELECT admission_json FROM bob_execution_admissions`)[0]!.admission_json;
    }).pipe(Effect.provide(live()), Effect.scoped);
    failLaunch = false;
    revoked = true;
    const before = inputs.length;
    yield* Effect.gen(function* () {
      const service = yield* Admission.ExecutionAdmission;
      const lookup = { contractVersion: "1", environmentId: "mini", requestId: request.requestId };
      assert.equal((yield* Effect.flip(service.find("bob", lookup))).code, "Forbidden");
      assert.equal(
        (yield* Effect.flip(service.submit("bob", request, request.requestId, sessionId))).code,
        "Forbidden",
      );
      assert.equal((yield* service.status("bob", lookup)).launched, false);
    }).pipe(Effect.provide(live()), Effect.scoped);
    assert.equal(inputs.length, before);
    revoked = false;
    const result = yield* Effect.gen(function* () {
      const service = yield* Admission.ExecutionAdmission;
      return yield* service.find("bob", {
        contractVersion: "1",
        requestId: request.requestId,
        environmentId: "mini",
      });
    }).pipe(Effect.provide(live()), Effect.scoped);
    assert.deepEqual(result, yield* decodeAdmissionJson(stored));
    assert.isTrue(inputs.length >= 2);
    assert.isTrue(
      inputs.every(
        (input) =>
          input.threadId === result.thread.threadId && input.commandId === inputs[0]!.commandId,
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects unsupported provider and shell policies before admission", () => {
  const provider = {
    ...config.executionProfiles.default,
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
  };
  const live = Admission.layer.pipe(
    Layer.provide(
      Layer.succeed(Bob.BobConfiguration, {
        read: Effect.succeed({ ...config, executionProfiles: { default: provider } }),
      }),
    ),
    Layer.provideMerge(dependencies),
    Layer.provide(Layer.mock(ThreadLaunch.ThreadLaunchService)({})),
  );
  return Effect.gen(function* () {
    yield* seedSession;
    const service = yield* Admission.ExecutionAdmission;
    const sql = yield* SqlClient.SqlClient;
    assert.equal(
      (yield* Effect.flip(service.submit("bob", request, request.requestId, sessionId))).code,
      "CapabilityUnavailable",
    );
    assert.equal((yield* sql`SELECT * FROM bob_execution_admissions`).length, 0);
  }).pipe(Effect.provide(live));
});

it.effect("keeps answers and stops bound to the original question, run and checkpoint", () => {
  const commands: string[] = [];
  const accepted = new Set<string>();
  let version = 11;
  let pending = true;
  let interrupted = false;
  let confirmed = false;
  let revoked = false;
  let run = 1;
  const threadLayer = Layer.mock(Threads.ThreadManagementService)({
    getThreadEventSequence: () => Effect.succeed(version),
    hasAcceptedReceipt: (id) => Effect.succeed(accepted.has(id)),
    delegatedTaskResultPending: () => Effect.succeed(false),
    getThreadRecords: (threadId) =>
      Effect.succeed({
        thread: {
          ...config.executionProfiles.default,
          id: threadId,
          projectId: "project",
          worktreePath: "/checkout",
        },
        runs: Array.from({ length: run }, (_, index) => ({
          id: "run-" + (index + 1),
          ordinal: index + 1,
          checkpointId: interrupted ? "checkpoint-" + (index + 1) : null,
          status: interrupted || index + 1 < run ? "interrupted" : "running",
          completedAt: interrupted ? "ready" : null,
        })),
        runtimeRequests: [
          ...(pending
            ? [
                {
                  id: "request-q",
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "live" },
                },
              ]
            : []),
          { id: "secret", kind: "approval", status: "pending" },
        ],
        turnItems: [
          {
            type: "user_input_request",
            requestId: "request-q",
            questions: [
              {
                id: "choice",
                header: "Preference",
                question: "Which one?",
                options: [{ label: "A", description: "One", preview: "private" }],
                initialAnswer: "private",
              },
            ],
          },
          { type: "user_input_request", requestId: "secret", questions: [{ question: "private" }] },
          ...(confirmed
            ? [{ type: "run_interrupt_result", runId: "run-" + run, status: "interrupted" }]
            : []),
        ],
        providerTurns: confirmed ? [] : [{ status: "running" }],
        providerThreads: [],
        subagents: [
          {
            id: "child",
            childThreadId: "thread-child",
            status: pending ? "running" : "completed",
            prompt: "private",
            result: "private",
          },
        ],
        checkpoints: interrupted
          ? [
              {
                id: "checkpoint-" + run,
                runId: "run-" + run,
                scopeId: "scope",
                status: "ready",
                ref: "refs/test",
              },
            ]
          : [],
        checkpointScopes: [{ id: "scope", kind: "root_run", cwd: "/checkout" }],
      } as unknown as OrchestrationV2ThreadProjection),
    dispatch: (command) =>
      Effect.sync(() => {
        commands.push(command.type);
        accepted.add(command.commandId);
        if (command.type === "runtime-request.respond") pending = false;
        if (command.type === "message.dispatch") {
          assert.isUndefined(command.manualContinuationOfRunId);
          interrupted = confirmed = false;
          run++;
        }
        return { sequence: ++version, storedEvents: [] };
      }),
  });
  const live = Admission.layer.pipe(
    Layer.provide(threadLayer),
    Layer.provide(
      Layer.succeed(Bob.BobConfiguration, {
        read: Effect.sync(() =>
          revoked
            ? {
                ...config,
                executionProfiles: {
                  default: { ...config.executionProfiles.default, subjects: [] },
                },
              }
            : config,
        ),
      }),
    ),
    Layer.provideMerge(dependencies),
    Layer.provide(
      Layer.mock(ThreadLaunch.ThreadLaunchService)({
        launch: (input) =>
          Effect.succeed({
            threadId: input.threadId!,
            resumed: false,
            projection: {
              runs: [{ id: "run-1", ordinal: 1 }],
            } as unknown as OrchestrationV2ThreadProjection,
          }),
      }),
    ),
  );
  return Effect.gen(function* () {
    yield* seedSession;
    const service = yield* Admission.ExecutionAdmission;
    const admission = yield* service.submit("bob", request, request.requestId, sessionId);
    const lookup = { contractVersion: "1", environmentId: "mini", requestId: request.requestId };
    const first = yield* service.status("bob", lookup);
    assert.equal(first.state, "waiting_for_input");
    assert.deepStrictEqual(first.children, [
      { id: "child", threadId: "thread-child", status: "running" },
    ]);
    assert.equal(first.questions[0]?.questions[0]?.question, "Which one?");
    assert.notInclude(JSON.stringify(first), "private");
    assert.deepStrictEqual(yield* service.status("bob", lookup), first);
    const command = (action: string, commandId = action) => ({
      ...lookup,
      action,
      commandId,
      expectedVersion: version,
      threadId: admission.thread.threadId,
      executionId: admission.executionId,
      attemptId: request.attemptId,
      expiresAt: "2099-01-01T00:00:00Z",
    });
    const answer = { ...command("answer"), questionId: "request-q", answers: { choice: "A" } };
    const send = <T extends { commandId: string }>(input: T) =>
      service.control("bob", input, input.commandId, sessionId);
    assert.equal(
      (yield* Effect.flip(send({ ...answer, attemptId: "other" }))).code,
      "StaleControl",
    );
    assert.equal(
      (yield* Effect.flip(send({ ...answer, expiresAt: "1970-01-01T00:00:00Z" }))).code,
      "CommandExpired",
    );
    assert.equal((yield* Effect.flip(send({ ...answer, questionId: "old" }))).code, "StaleControl");
    assert.equal((yield* send(answer)).observed.state, "running");
    assert.equal((yield* send(answer)).observed.state, "running");
    assert.equal(
      (yield* Effect.flip(send({ ...answer, answers: { choice: "B" } }))).code,
      "IdempotencyConflict",
    );
    assert.equal(
      (yield* Effect.flip(send({ ...answer, commandId: "again" }))).code,
      "StaleControl",
    );
    assert.deepStrictEqual(commands, ["runtime-request.respond"]);
    assert.equal((yield* send(command("pause"))).observed.state, "pause_requested");
    // Simulate a restart after T3 accepted the interrupt but before Bob recorded its acknowledgement.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE bob_execution_controls SET acknowledged=0 WHERE command_id='pause'`;
    interrupted = true;
    version++;
    assert.equal((yield* service.status("bob", lookup)).state, "pause_requested");
    confirmed = true;
    version++;
    // A later cancel recorded before dispatch cannot supersede the accepted pause.
    yield* sql`INSERT INTO bob_execution_controls (command_id,request_id,action,run_id,fingerprint)
               VALUES ('never-sent',${request.requestId},'cancel','run-1','pending')`;
    assert.equal((yield* service.status("bob", lookup)).state, "paused");
    assert.equal(
      (yield* sql`SELECT acknowledged FROM bob_execution_controls WHERE command_id='pause'`)[0]
        ?.acknowledged,
      0,
    );
    const resume = { ...command("resume"), checkpointId: "checkpoint-1" };
    assert.equal(
      (yield* Effect.flip(send({ ...resume, checkpointId: "wrong" }))).code,
      "StaleControl",
    );
    revoked = true;
    assert.equal((yield* Effect.flip(send(resume))).code, "Forbidden");
    revoked = false;
    assert.equal((yield* send(resume)).observed.runId, "run-2");
    assert.equal((yield* send(command("drain"))).observed.state, "draining");
    assert.equal((yield* send(command("cancel"))).observed.state, "cancel_requested");
    confirmed = interrupted = true;
    version++;
    assert.equal((yield* service.status("bob", lookup)).state, "cancelled");
    assert.deepStrictEqual(commands, [
      "runtime-request.respond",
      "run.interrupt",
      "message.dispatch",
      "run.interrupt",
      "thread.stop",
    ]);
  }).pipe(Effect.provide(live));
});
