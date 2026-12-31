import {
  BobExecutionRequest,
  BobExecutionAdmission,
  BobFindExecution,
} from "@t3tools/contracts/bobContract";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bob ids are synchronous sha256 digests and UUIDs computed inside row mapping.
import * as NodeCrypto from "node:crypto";
import { CommandId, type AuthSessionId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ThreadLaunchInput } from "@t3tools/contracts/orchestrationV2";
import {
  BobCoordinationError,
  BobProfileQuery,
  type BobProfileResult,
  type BobExecutionStatus,
  type BobControlResult,
  type BobBundle,
  type SubmitExecutionInput,
  type SubmitExecutionOutput,
  type GetCapabilitiesOutput,
} from "@t3tools/contracts/bobCoordination";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as BobCoordination from "./BobCoordination.ts";

import {
  canonical,
  digest,
  denied,
  changed,
  boundToProject,
  invalid,
  makeRuntimeCheck,
  makeSessionCheck,
} from "./ExecutionPolicy.ts";
import { makeExport } from "./ExecutionBundle.ts";
import * as Builder from "./BuilderPolicy.ts";
import { makeObservation, makeControl } from "./ExecutionControls.ts";

const decodeProfileQuery = Schema.decodeUnknownEffect(BobProfileQuery, {
  onExcessProperty: "error",
});
const BobExecutionRequestJson = Schema.fromJsonString(BobExecutionRequest);
const ThreadLaunchInputJson = Schema.fromJsonString(OrchestrationV2ThreadLaunchInput);
const BobExecutionAdmissionJson = Schema.fromJsonString(BobExecutionAdmission);
const decodeBobExecutionRequestJson = Schema.decodeEffect(BobExecutionRequestJson);
const decodeThreadLaunchInputJson = Schema.decodeEffect(ThreadLaunchInputJson);
const encodeThreadLaunchInputJson = Schema.encodeEffect(ThreadLaunchInputJson);
const decodeBobExecutionAdmissionJson = Schema.decodeEffect(BobExecutionAdmissionJson);
const encodeBobExecutionAdmissionJson = Schema.encodeEffect(BobExecutionAdmissionJson);
const decodeBobExecutionRequest = Schema.decodeUnknownEffect(BobExecutionRequest, {
  onExcessProperty: "error",
});
const decodeBobFindExecution = Schema.decodeUnknownEffect(BobFindExecution, {
  onExcessProperty: "error",
});
const isBobCoordinationError = Schema.is(BobCoordinationError);

export interface AdmissionRow {
  readonly session_id: string | null;
  readonly policy_digest: string | null;
  readonly run_id: string | null;
  readonly request_id: string;
  readonly owner: string;
  readonly request_json: string;
  readonly launch_json: string;
  readonly admission_json: string;
  readonly launched: number;
}
const conflict = () =>
  new BobCoordinationError({
    code: "IdempotencyConflict",
    status: 409,
    message: "Request or attempt identifier already has a different immutable payload.",
  });
export class ExecutionAdmission extends Context.Service<
  ExecutionAdmission,
  {
    readonly submit: (
      owner: string,
      input: unknown,
      key: string | undefined,
      sessionId: AuthSessionId,
      expectedDigest?: string,
    ) => Effect.Effect<SubmitExecutionOutput, BobCoordinationError>;
    readonly find: (
      owner: string,
      input: unknown,
    ) => Effect.Effect<SubmitExecutionOutput, BobCoordinationError>;
    readonly storeId: string;
    readonly bundle: (
      owner: string,
      input: unknown,
    ) => Effect.Effect<BobBundle, BobCoordinationError>;
    readonly control: (
      owner: string,
      input: unknown,
      key: string | undefined,
      sessionId: AuthSessionId,
    ) => Effect.Effect<BobControlResult, BobCoordinationError>;
    readonly status: (
      owner: string,
      input: unknown,
    ) => Effect.Effect<BobExecutionStatus, BobCoordinationError>;
    readonly profile: (
      owner: string,
      input: unknown,
    ) => Effect.Effect<BobProfileResult, BobCoordinationError>;
    readonly capabilities: Effect.Effect<GetCapabilitiesOutput, BobCoordinationError>;
  }
>()("t3/coordination/ExecutionAdmission") {}
const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const configuration = yield* BobCoordination.BobConfiguration;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const launcher = yield* ThreadLaunchService.ThreadLaunchService;
  const mutex = yield* Semaphore.make(1);
  const storageError = () =>
    new BobCoordinationError({
      code: "StorageUnavailable",
      status: 503,
      message:
        "Execution admission could not be confirmed. Retry with the same request identifier.",
    });
  const [store] = yield* sql<{ id: string }>`SELECT id FROM bob_execution_store`.pipe(
    Effect.mapError(storageError),
  );
  if (!store) return yield* storageError();
  const { id: storeId } = store;
  const projects = yield* ProjectStore.make;
  const present = Effect.fn("ExecutionAdmission.projectPresent")(function* (id: string) {
    const project = yield* projects.get(ProjectId.make(id)).pipe(Effect.mapError(storageError));
    return Option.isSome(project) && project.value.archivedAt === null;
  });
  const assertRuntime = yield* makeRuntimeCheck;
  const checkSession = yield* makeSessionCheck;
  const observation = yield* makeObservation(storeId);
  const observe = Effect.fn("ExecutionAdmission.observe")(function* (
    ...args: Parameters<typeof observation>
  ) {
    const status = yield* observation(...args);
    const [row] = yield* sql<{
      usage_json: string;
      claimed: number;
    }>`SELECT usage_json,claimed FROM bob_builder_usage WHERE request_id=${args[0].request_id}`.pipe(
      Effect.mapError(storageError),
    );
    if (!row || (!row.claimed && !status.receipt)) return status;
    const usage = yield* Builder.decodeUsage(row.usage_json).pipe(Effect.mapError(storageError));
    return { ...status, usage };
  });
  const control = yield* makeControl;
  const profileQuery = Effect.fn("ExecutionAdmission.profile")(function* (
    owner: string,
    raw: unknown,
  ) {
    const input = yield* decodeProfileQuery(raw).pipe(Effect.mapError(invalid));
    if (input.environmentId !== (yield* environment.getEnvironmentId)) return yield* denied();
    const config = yield* configuration.read;
    const profile = config.executionProfiles[input.executionProfileId];
    if (!profile?.subjects?.includes(owner) || !profile.publication) return yield* denied();
    if (
      input.target &&
      (input.environmentId !== input.target.environmentId ||
        canonical(config.projects[input.target.projectId]?.target) !== canonical(input.target) ||
        !(yield* present(input.target.projectId)) ||
        (profile.publication.mode === "reviewed" &&
          canonical(profile.publication.repository) !== canonical(input.target.repository)))
    )
      return yield* denied();
    yield* assertRuntime(profile, input.target?.projectId);
    return {
      ...input,
      storeId,
      publication: profile.publication.mode,
      policyDigest: digest(profile),
      enforced: true,
    };
  });
  const policy = Effect.fn("ExecutionAdmission.policy")(function* (
    owner: string,
    request: SubmitExecutionInput,
    expectedDigest?: string | null,
  ) {
    const config = yield* configuration.read;
    const environmentId = yield* environment.getEnvironmentId;
    if (
      request.target.environmentId !== environmentId ||
      !boundToProject(config, request) ||
      !(yield* present(request.target.projectId))
    )
      return yield* new BobCoordinationError({
        code: "TargetMismatch",
        status: 409,
        message: "Execution target is not configured in this environment.",
      });
    const profile = config.executionProfiles[request.executionProfileId];
    if (!profile)
      return yield* new BobCoordinationError({
        code: "CapabilityUnavailable",
        status: 501,
        message: "Execution profile is not configured in this environment.",
      });
    if (!profile.subjects?.includes(owner) || !profile.publication) return yield* denied();
    const grant = profile.publication;
    if (
      grant.mode === "reviewed" &&
      (grant.branch !== request.workspace.branch ||
        canonical(grant.repository) !== canonical(request.target.repository))
    )
      return yield* denied();
    if (
      (expectedDigest !== undefined || grant.mode === "reviewed" || profile.builder) &&
      expectedDigest !== digest(profile)
    )
      return yield* changed();
    if (profile.builder && request.workspace.baseRevision !== profile.builder.baseRevision)
      return yield* changed();
    yield* assertRuntime(profile, request.target.projectId);
    return profile;
  });
  const recover = Effect.fn("ExecutionAdmission.recover")(function* (row: AdmissionRow) {
    const request = yield* decodeBobExecutionRequestJson(row.request_json).pipe(
      Effect.mapError(storageError),
    );
    if (!row.launched) {
      const profile = yield* policy(row.owner, request, row.policy_digest);
      yield* checkSession(row.owner, row.session_id, profile.publication?.mode === "reviewed");
      // The full launch (including the environment-local model selection) was
      // pinned before side effects. ThreadLaunchService replays its own durable
      // create/message receipts using these same IDs after any interruption.
      const launch = yield* decodeThreadLaunchInputJson(row.launch_json).pipe(
        Effect.mapError(storageError),
      );
      if (!launch.threadId || !launch.initialMessage) return yield* storageError();
      const result = yield* launcher
        .launch({
          commandId: launch.commandId,
          threadId: launch.threadId,
          projectId: launch.projectId,
          title: launch.title,
          modelSelection: launch.modelSelection,
          runtimeMode: launch.runtimeMode,
          interactionMode: launch.interactionMode,
          createdBy: "agent",
          creationSource: "server",
          workspaceStrategy: {
            type: "worktree",
            baseRef: request.workspace.baseRevision,
            branch: request.workspace.branch,
            startFromOrigin: false,
          },
          initialMessage: { text: launch.initialMessage.text, attachments: [] },
        })
        .pipe(
          Effect.mapError(
            BobCoordination.mapBobError({
              code: "ExecutionUnknown",
              status: 503,
              message:
                "Admission is durable but thread launch is not yet confirmed. Find the same request before retrying.",
            }),
          ),
        );
      yield* sql`UPDATE bob_execution_admissions SET launched=1,run_id=${result.projection.runs.find((run) => run.ordinal === 1)?.id ?? null} WHERE request_id=${row.request_id}`.pipe(
        Effect.mapError(storageError),
      );
    }
    return yield* decodeBobExecutionAdmissionJson(row.admission_json).pipe(
      Effect.mapError(storageError),
    );
  });
  const submit = Effect.fn("ExecutionAdmission.submit")(function* (
    owner: string,
    raw: unknown,
    key: string | undefined,
    sessionId: AuthSessionId,
    expectedDigest?: string,
  ) {
    const request = yield* decodeBobExecutionRequest(raw).pipe(
      Effect.mapError(
        BobCoordination.mapBobError({
          code: "InvalidRequest",
          status: 400,
          message: "Execution request does not match the ForgeC contract.",
        }),
      ),
    );
    if (request.requestId !== key)
      return yield* new BobCoordinationError({
        code: "InvalidRequest",
        status: 400,
        message: "Idempotency-Key must equal requestId.",
      });
    const profile = yield* policy(owner, request, expectedDigest);
    yield* checkSession(owner, sessionId, profile.publication?.mode === "reviewed");
    const row = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing =
            yield* sql<AdmissionRow>`SELECT * FROM bob_execution_admissions WHERE request_id=${request.requestId}`;
          if (existing[0]) {
            if (existing[0].owner !== owner || existing[0].request_json !== canonical(request))
              return yield* conflict();
            if (existing[0].policy_digest !== digest(profile)) return yield* changed();
            return existing[0];
          }
          const attempts =
            yield* sql`SELECT request_id FROM bob_execution_admissions WHERE attempt_id=${request.attemptId}`;
          if (attempts.length) return yield* conflict();
          const threadId = ThreadId.make(NodeCrypto.randomUUID());
          const commandId = CommandId.make(
            `bob-${NodeCrypto.createHash("sha256")
              .update(canonical([owner, request.requestId]))
              .digest("hex")}`,
          );
          const admission: SubmitExecutionOutput = {
            contractVersion: "1",
            requestId: request.requestId,
            attemptId: request.attemptId,
            executionId: NodeCrypto.randomUUID(),
            target: request.target,
            thread: {
              environmentId: request.target.environmentId,
              projectId: request.target.projectId,
              threadId,
            },
          };
          const launch: ThreadLaunchService.ThreadLaunchInput = {
            commandId,
            threadId,
            projectId: ProjectId.make(request.target.projectId),
            title: request.work.title,
            modelSelection: profile.modelSelection,
            runtimeMode: profile.runtimeMode,
            interactionMode: "default",
            createdBy: "agent",
            creationSource: "server",
            workspaceStrategy: {
              type: "worktree",
              baseRef: request.workspace.baseRevision,
              branch: request.workspace.branch,
              startFromOrigin: false,
            },
            initialMessage: {
              text: `${request.work.title}\n\n${request.work.instructions}\n\nAcceptance criteria:\n${request.work.acceptanceCriteria.map((criterion) => `- ${criterion}`).join("\n")}`,
              attachments: [],
            },
          };
          const launchJson = yield* encodeThreadLaunchInputJson(launch);
          const admissionJson = yield* encodeBobExecutionAdmissionJson(admission);
          const stored: AdmissionRow = {
            request_id: request.requestId,
            session_id: sessionId,
            owner,
            request_json: canonical(request),
            launch_json: launchJson,
            admission_json: admissionJson,
            launched: 0,
            run_id: null,
            policy_digest: digest(profile),
          };
          yield* sql`INSERT INTO bob_execution_admissions (request_id,attempt_id,owner,request_json,launch_json,admission_json,policy_digest,session_id) VALUES (${request.requestId},${request.attemptId},${owner},${stored.request_json},${stored.launch_json},${stored.admission_json},${stored.policy_digest},${sessionId})`;
          if (profile.builder) {
            yield* sql`INSERT INTO bob_builder_usage (request_id,thread_id,usage_json) VALUES (${request.requestId},${threadId},${canonical(Builder.initialUsage(profile.builder, false))})`;
          }
          return stored;
        }),
      )
      .pipe(Effect.mapError((error) => (isBobCoordinationError(error) ? error : storageError())));
    return yield* recover(row);
  });
  const lookup = Effect.fn("ExecutionAdmission.lookup")(function* (owner: string, raw: unknown) {
    const input = yield* decodeBobFindExecution(raw).pipe(
      Effect.mapError(
        BobCoordination.mapBobError({
          code: "InvalidRequest",
          status: 400,
          message: "Invalid execution lookup.",
        }),
      ),
    );
    if (input.environmentId !== (yield* environment.getEnvironmentId))
      return yield* new BobCoordinationError({
        code: "TargetMismatch",
        status: 409,
        message: "Lookup names another environment.",
      });
    const rows =
      yield* sql<AdmissionRow>`SELECT * FROM bob_execution_admissions WHERE request_id=${input.requestId}`.pipe(
        Effect.mapError(storageError),
      );
    if (!rows[0])
      return yield* new BobCoordinationError({
        code: "NotFound",
        status: 404,
        message: "Execution request not found.",
      });
    if (rows[0].owner !== owner) return yield* denied();
    const request = yield* decodeBobExecutionRequestJson(rows[0].request_json).pipe(
      Effect.mapError(storageError),
    );
    if (request.target.environmentId !== input.environmentId) return yield* denied();
    return rows[0];
  });
  const pendingRecovery =
    sql<AdmissionRow>`SELECT * FROM bob_execution_admissions WHERE launched=0`.pipe(
      Effect.flatMap((rows) =>
        Effect.forEach(
          rows,
          (row) =>
            mutex
              .withPermits(1)(recover(row))
              .pipe(
                Effect.catch(() =>
                  Effect.logWarning(
                    "Bob execution remains pending; retry lookup to recover admission.",
                  ),
                ),
              ),
          { discard: true },
        ),
      ),
      Effect.catch(() =>
        Effect.logWarning("Bob execution recovery could not read pending admissions."),
      ),
    );
  yield* Effect.forkScoped(pendingRecovery);
  return ExecutionAdmission.of({
    storeId,
    bundle: yield* makeExport,
    profile: profileQuery,
    control: Effect.fn("ExecutionAdmission.control")((owner, raw, key, sessionId) =>
      mutex.withPermits(1)(
        control(owner, raw, key, (input) =>
          Effect.gen(function* () {
            const row = yield* lookup(owner, {
              contractVersion: input.contractVersion,
              environmentId: input.environmentId,
              requestId: input.requestId,
            });
            const request = yield* decodeBobExecutionRequestJson(row.request_json).pipe(
              Effect.mapError(storageError),
            );
            if (input.action === "cancel") {
              const [builder] =
                yield* sql`SELECT request_id FROM bob_builder_usage WHERE request_id=${row.request_id}`.pipe(
                  Effect.mapError(storageError),
                );
              if (builder) {
                yield* checkSession(owner, sessionId, false);
                return yield* observe(
                  row,
                  yield* decodeBobExecutionAdmissionJson(row.admission_json).pipe(
                    Effect.mapError(storageError),
                  ),
                );
              }
            }
            const profile = yield* policy(owner, request, row.policy_digest);
            if (
              profile.builder &&
              (input.action !== "answer" ||
                (input.answers?.edit !== "approve" && input.answers?.edit !== "decline"))
            )
              return yield* denied();
            yield* checkSession(owner, sessionId, profile.publication?.mode === "reviewed");
            const admission = yield* decodeBobExecutionAdmissionJson(row.admission_json).pipe(
              Effect.mapError(storageError),
            );
            return yield* observe(row, admission, profile);
          }),
        ),
      ),
    ),
    status: Effect.fn("ExecutionAdmission.status")(function* (owner, input) {
      const row = yield* lookup(owner, input);
      const admission = yield* decodeBobExecutionAdmissionJson(row.admission_json).pipe(
        Effect.mapError(storageError),
      );
      return yield* observe(row, admission);
    }),
    submit: Effect.fn("ExecutionAdmission.submit")((owner, input, key, sessionId, expectedDigest) =>
      mutex.withPermits(1)(submit(owner, input, key, sessionId, expectedDigest)),
    ),
    find: Effect.fn("ExecutionAdmission.find")((owner, input) =>
      mutex.withPermits(1)(lookup(owner, input).pipe(Effect.flatMap(recover))),
    ),
    capabilities: configuration.read.pipe(
      Effect.map((config) => ({
        contractVersion: "1",
        operations: [
          "SubmitExecution",
          "FindExecution",
          "GetCapabilities",
          "GetExecutionStatus",
          "GetExecutionProfile",
          "ControlExecution",
          "ExportExecutionBundle",
        ],
        executionProfiles: Object.keys(config.executionProfiles),
        validationProfiles: [],
        eventResume: false,
        durableExecutionAdmission: true,
      })),
    ),
  });
});
export const layer = Layer.effect(ExecutionAdmission, make);
