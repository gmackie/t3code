import {
  CommandId,
  MessageId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2ServerCommand,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { bobOperationSchemas } from "@t3tools/contracts/bobContract";
import {
  BobControl,
  BobCoordinationError,
  type BobExecutionStatus,
  type BobControlResult,
  type BobExecutionProfile,
  type SubmitExecutionOutput,
  type RecordExecutionReceiptInput,
} from "@t3tools/contracts/bobCoordination";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  CloseRecoveredInputs,
  CommandPrecondition,
} from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import type { AdmissionRow } from "./ExecutionAdmission.ts";
import { canonical, changed, digest, invalid, stale } from "./ExecutionPolicy.ts";

const decodeControl = Schema.decodeUnknownEffect(BobControl, { onExcessProperty: "error" });
const decodeReceipt = Schema.decodeEffect(
  Schema.fromJsonString(bobOperationSchemas.get("RecordExecutionReceipt")!.input),
);
const unavailable = () =>
  new BobCoordinationError({
    code: "ExecutionUnknown",
    status: 503,
    message: "Execution state could not be confirmed. Retry the same command or refresh status.",
  });
const isBobError = Schema.is(BobCoordinationError);
const wrap = (error: unknown) => (isBobError(error) ? error : unavailable());

const nativeCommandId = (owner: string, id: string) =>
  CommandId.make("bob-control-" + digest([owner, id]));

export const makeLatestControl = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  return Effect.fn("ExecutionControls.latestControl")(function* (
    row: Pick<AdmissionRow, "request_id" | "owner">,
    runId: string,
  ) {
    const controls = yield* sql<{
      command_id: string;
      action: BobControl["action"];
      acknowledged: number;
    }>`SELECT command_id,action,acknowledged FROM bob_execution_controls
       WHERE request_id=${row.request_id} AND run_id=${runId} AND action<>'answer'
       ORDER BY rowid DESC`;
    // A restart can separate the native command commit from Bob's acknowledgement.
    // Read the durable receipt without replaying the command or changing passive status.
    for (const control of controls) {
      if (
        control.acknowledged ||
        (yield* threads.hasAcceptedReceipt(nativeCommandId(row.owner, control.command_id)))
      )
        return control;
    }
    return undefined;
  });
});

// Recovery can park a follow-up after the native answer committed but before
// its first provider turn. Match the actual run.created event, never infer
// ownership from a user message or the fact it followed a cancelled run.
export const makeHeldAnswer = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return Effect.fn("ExecutionControls.heldAnswer")(function* (
    row: Pick<AdmissionRow, "owner" | "request_id">,
    threadId: ThreadId,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    const held = runs.filter(
      (r) => r.status === "queued" && r.queueHeld && r.userMessageId.startsWith("async-answer:"),
    );
    if (!held.length) return;
    const answers = yield* sql<{
      command_id: string;
    }>`SELECT command_id FROM bob_execution_controls WHERE request_id=${row.request_id} AND action='answer'`;
    if (!answers.length) return;
    const commands = answers.map((answer) => nativeCommandId(row.owner, answer.command_id));
    const events = yield* sql<{
      run_id: string;
    }>`SELECT json_extract(metadata_json,'$.runId') AS run_id
      FROM orchestration_events WHERE ${sql.in("command_id", commands)}
        AND application_event_version=2 AND aggregate_kind='thread' AND stream_id=${threadId} AND event_type='run.created'`;
    return held.find((r) => events.some((e) => e.run_id === r.id));
  });
});

export const makeObservation = Effect.fn("ExecutionControls.makeObservation")(function* (
  storeId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const latestControl = yield* makeLatestControl;
  const heldAnswer = yield* makeHeldAnswer;
  return Effect.fn("ExecutionControls.observe")(function* (
    row: AdmissionRow,
    admission: SubmitExecutionOutput,
    profile?: BobExecutionProfile,
  ) {
    const initial: BobExecutionStatus = {
      contractVersion: "1",
      storeId,
      admission,
      launched: !!row.launched,
      runId: row.run_id,
      version: 0,
      state: "admitted",
      pendingRequestIds: [],
      questions: [],
      children: [],
      checkpointId: null,
      receipt: null,
    };
    if (!row.launched) return initial;
    const threadId = ThreadId.make(admission.thread.threadId);
    const version = yield* threads.getThreadEventSequence(threadId);
    const projection = yield* threads.getThreadRecords(
      threadId,
      [
        "runs",
        "runtimeRequests",
        "subagents",
        "checkpoints",
        "checkpointScopes",
        "providerThreads",
        "providerTurns",
        "turnItems",
      ],
      {
        runtimeRequestStatuses: ["pending"],
        turnItemTypes: ["user_input_request", "run_interrupt_result"],
        runningProviderTurnsOnly: true,
      },
    );
    const thread = projection.thread;
    if (
      thread.id !== threadId ||
      thread.projectId !== admission.target.projectId ||
      (profile &&
        (thread.runtimeMode !== profile.runtimeMode ||
          canonical(thread.modelSelection) !== canonical(profile.modelSelection) ||
          thread.archivedAt ||
          thread.deletedAt))
    )
      return yield* changed();
    const [stored] = yield* sql<{
      payload_json: string;
    }>`SELECT payload_json FROM bob_execution_receipts WHERE request_id=${row.request_id}`;
    const receipt = stored
      ? ((yield* decodeReceipt(stored.payload_json)) as RecordExecutionReceiptInput)
      : null;
    const parked = yield* heldAnswer(row, threadId, projection.runs);
    const latest =
      parked ??
      projection.runs.filter((run) => !run.queueHeld).sort((a, b) => b.ordinal - a.ordinal)[0];
    if (!latest || !projection.runs.some((run) => run.id === row.run_id && run.ordinal === 1))
      return { ...initial, version, state: "unknown" as const, receipt };
    const pendingRequestIds = projection.runtimeRequests
      .filter(
        (request) =>
          request.kind === "user_input" &&
          request.status === "pending" &&
          request.responseCapability.type !== "not_resumable",
      )
      .map((request) => request.id);
    const questions = projection.turnItems.flatMap((item) => {
      if (item.type !== "user_input_request" || !pendingRequestIds.includes(item.requestId))
        return [];
      return [
        {
          requestId: item.requestId,
          questions: item.questions.map(
            ({
              id,
              header,
              question,
              options,
              multiSelect,
              minSelections,
              allowCustomAnswer,
              required,
            }) => ({
              id,
              header,
              question,
              options: options.map(({ label, description, value }) => ({
                label,
                description,
                ...(value !== undefined ? { value } : {}),
              })),
              ...(multiSelect !== undefined ? { multiSelect } : {}),
              ...(required !== undefined ? { required } : {}),
              ...(minSelections !== undefined ? { minSelections } : {}),
              ...(allowCustomAnswer !== undefined ? { allowCustomAnswer } : {}),
            }),
          ),
        },
      ];
    });
    const children = projection.subagents.map((child) => ({
      id: child.id,
      threadId: child.childThreadId,
      status: child.parked ? "waiting" : child.status,
    }));
    const checkpointId =
      projection.checkpoints.find(
        (checkpoint) =>
          checkpoint.runId === latest.id &&
          checkpoint.id === latest.checkpointId &&
          checkpoint.status === "ready" &&
          !checkpoint.conversationOnly &&
          projection.checkpointScopes.some(
            (scope) =>
              scope.id === checkpoint.scopeId &&
              scope.kind === "root_run" &&
              scope.cwd === thread.worktreePath,
          ),
      )?.id ?? null;
    const requested = yield* latestControl(row, latest.id);
    const workPending =
      children.some((child) => ["running", "pending", "waiting"].includes(child.status)) ||
      projection.providerThreads.some(
        (thread) => (thread.pendingBackgroundTasks?.length ?? 0) > 0,
      ) ||
      projection.providerTurns.some(
        (turn) => turn.status === "running" || turn.status === "pending",
      ) ||
      (yield* threads.delegatedTaskResultPending(threadId));
    const interrupted =
      latest.status === "interrupted" &&
      !!latest.completedAt &&
      !workPending &&
      projection.turnItems.some(
        (item) =>
          item.type === "run_interrupt_result" &&
          item.runId === latest.id &&
          item.status === "interrupted",
      );
    let state: BobExecutionStatus["state"] = "unknown";
    if (receipt)
      state =
        receipt.outcome === "succeeded"
          ? "completed"
          : receipt.outcome === "cancelled"
            ? "cancelled"
            : "failed";
    // A held answer has no resumable checkpoint. The controller can cancel
    // the original attempt or an operator can release the existing T3 queue.
    else if (parked) state = "paused";
    // Startup retires the lost run, but its saved question can still resume the assignment.
    else if (
      pendingRequestIds.length &&
      latest.status === "cancelled" &&
      requested?.action !== "cancel"
    )
      state = "waiting_for_input";
    else if (latest.status === "cancelled" && latest.completedAt && !workPending)
      state = "cancelled";
    else if (latest.status === "failed" && !workPending) state = "failed";
    else if (requested?.action === "cancel") state = interrupted ? "cancelled" : "cancel_requested";
    else if (requested?.action === "pause" || requested?.action === "drain")
      state =
        interrupted && checkpointId
          ? "paused"
          : requested.action === "drain"
            ? "draining"
            : "pause_requested";
    else if (pendingRequestIds.length) state = "waiting_for_input";
    else if (
      workPending ||
      ["preparing", "starting", "running", "waiting", "queued"].includes(latest.status)
    )
      state = "running";
    else if (latest.status === "completed") state = "completed";
    return {
      ...initial,
      version,
      state,
      runId: latest.id,
      checkpointId,
      pendingRequestIds,
      questions,
      children,
      receipt,
    };
  }, Effect.mapError(wrap));
});

const dispatchCommand = (
  input: BobControl,
  status: BobExecutionStatus,
  owner: string,
): OrchestrationV2ServerCommand | undefined => {
  if (
    !status.launched ||
    !status.runId ||
    status.receipt ||
    status.version !== input.expectedVersion
  )
    return;
  const threadId = ThreadId.make(input.threadId);
  const runId = RunId.make(status.runId);
  const commandId = nativeCommandId(owner, input.commandId);
  const base = { threadId, commandId };
  if (input.action === "answer") {
    const pending = status.questions.find((question) => question.requestId === input.questionId);
    const answers = input.answers;
    if (
      status.state !== "waiting_for_input" ||
      !answers ||
      !pending ||
      !input.questionId ||
      input.checkpointId ||
      Object.keys(answers).length === 0 ||
      Object.keys(answers).some(
        (id) => !pending.questions.some((question) => question.id === id),
      ) ||
      pending.questions.some(
        (question) => question.required && !Object.hasOwn(answers, question.id),
      )
    )
      return;
    return {
      ...base,
      type: "runtime-request.respond",
      requestId: RuntimeRequestId.make(input.questionId),
      answers,
      createdBy: "agent",
      creationSource: "server",
    };
  }
  if (input.questionId || input.answers) return;
  if (input.action === "resume") {
    if (
      status.state !== "paused" ||
      !input.checkpointId ||
      input.checkpointId !== status.checkpointId
    )
      return;
    return {
      ...base,
      type: "message.dispatch",
      messageId: MessageId.make(commandId),
      text: "Resume the interrupted assignment.",
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      manualContinuationOfRunId: runId,
      dispatchMode: { type: "start_immediately" },
    };
  }
  if (
    input.checkpointId ||
    !["running", "waiting_for_input", "paused", "pause_requested", "draining"].includes(
      status.state,
    )
  )
    return;
  if (input.action === "cancel") return { ...base, type: "thread.stop" };
  if (status.state !== "running" && status.state !== "waiting_for_input") return;
  // Both requests hold the queue. Never declare the host drained on dispatch alone.
  return { ...base, type: "run.interrupt", runId, holdQueue: true };
};

export const makeControl = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const runner = yield* ProcessRunner.ProcessRunner;
  return Effect.fn("ExecutionControls.control")(function* (
    owner: string,
    raw: unknown,
    key: string | undefined,
    authorize: (input: BobControl) => Effect.Effect<BobExecutionStatus, BobCoordinationError>,
  ) {
    const input = yield* decodeControl(raw).pipe(Effect.mapError(invalid));
    if (
      input.commandId !== key ||
      !Number.isFinite(Date.parse(input.expiresAt)) ||
      !input.expiresAt.endsWith("Z")
    )
      return yield* invalid();
    const status = yield* authorize(input);
    if (
      status.admission.attemptId !== input.attemptId ||
      status.admission.executionId !== input.executionId ||
      status.admission.thread.threadId !== input.threadId
    )
      return yield* stale();
    if (Date.parse(input.expiresAt) <= (yield* Clock.currentTimeMillis))
      return yield* new BobCoordinationError({
        status: 409,
        code: "CommandExpired",
        message: "Execution control expired.",
      });
    const fingerprint = digest([owner, input]);
    const [previous] = yield* sql<{
      fingerprint: string;
      acknowledged: number;
    }>`SELECT fingerprint,acknowledged FROM bob_execution_controls WHERE command_id=${key}`;
    if (previous && previous.fingerprint !== fingerprint)
      return yield* new BobCoordinationError({
        status: 409,
        code: "IdempotencyConflict",
        message: "Command identifier is already in use.",
      });
    const response = (observed: BobExecutionStatus): BobControlResult => ({
      contractVersion: "1",
      commandId: input.commandId,
      requested: input.action,
      observed,
    });
    if (previous?.acknowledged) return response(status);
    // An answer can already have closed the question and advanced the version.
    if (previous && (yield* threads.hasAcceptedReceipt(nativeCommandId(owner, key)))) {
      yield* sql`UPDATE bob_execution_controls SET acknowledged=1 WHERE command_id=${key}`;
      return response(yield* authorize(input));
    }
    let command = dispatchCommand(input, status, owner);
    if (!command) return yield* stale();
    if (command.type === "message.dispatch") {
      const { thread, checkpoints, providerSessions, providerThreads } =
        yield* threads.getThreadRecords(command.threadId, [
          "checkpoints",
          "providerSessions",
          "providerThreads",
        ]);
      const snapshot = checkpoints.find((item) => item.id === input.checkpointId);
      if (!snapshot?.ref || !thread.worktreePath) return yield* stale();
      const result = yield* runner.run({
        command: "git",
        cwd: thread.worktreePath,
        args: [
          "--no-optional-locks",
          "diff",
          "--quiet",
          "--no-ext-diff",
          "--no-textconv",
          snapshot.ref,
          "--",
        ],
      });
      if (result.code !== 0) return yield* stale();
      const extras = yield* runner.run({
        command: "git",
        cwd: thread.worktreePath,
        args: ["--no-optional-locks", "ls-files", "--others", "--exclude-standard", "-z", "--"],
      });
      if (extras.code !== 0 || extras.stdout.length) return yield* stale();
      if (
        thread.modelSelection.instanceId === "devReplay" &&
        thread.runtimeMode === "approval-required"
      ) {
        // The bundled replay accepts an ordinary next prompt, never native resume.
        const { manualContinuationOfRunId: _, ...prompt } = command;
        command = prompt;
      } else {
        const source = providerThreads.find((t) => t.id === thread.activeProviderThreadId);
        const session = providerSessions.find((s) => s.id === source?.providerSessionId);
        if (!session?.capabilities.turns.supportsNativeResume) return yield* changed();
      }
    }
    // Never store a second copy of the answers. A crash before acknowledgement
    // replays the same T3 command ID through the orchestrator's durable receipt.
    if (!previous)
      yield* sql`INSERT INTO bob_execution_controls(command_id,request_id,action,run_id,fingerprint) VALUES (${key},${input.requestId},${input.action},${status.runId},${fingerprint})`;
    if (
      (yield* threads.getThreadEventSequence(ThreadId.make(input.threadId))) !==
      input.expectedVersion
    )
      return yield* stale();
    yield* threads.dispatch(command).pipe(
      Effect.provideService(
        CloseRecoveredInputs,
        command.type === "thread.stop"
          ? status.state === "paused" && !status.checkpointId && status.runId
            ? { heldAnswerRunId: RunId.make(status.runId) }
            : {}
          : undefined,
      ),
      Effect.provideService(CommandPrecondition, {
        commandId: command.commandId,
        expectedSequence: input.expectedVersion,
        expiresAtMillis: Date.parse(input.expiresAt),
      }),
      Effect.mapError((error) =>
        error._tag === "OrchestratorCommandRejectedError" ? stale() : unavailable(),
      ),
    );
    yield* sql`UPDATE bob_execution_controls SET acknowledged=1 WHERE command_id=${key}`;
    return response(yield* authorize(input));
  }, Effect.mapError(wrap));
});
