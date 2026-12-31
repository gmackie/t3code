import {
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2ProviderCapabilities } from "@t3tools/contracts/orchestrationV2";
import * as Adapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Settings from "../serverSettings.ts";
import * as Registry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Broker from "./BuilderBroker.ts";
import * as Bob from "./BobCoordination.ts";
import { allowed, driver, instanceId, model } from "./BuilderPolicy.ts";

const capabilities: OrchestrationV2ProviderCapabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: false,
    supportsProviderSwitchingViaHandoff: false,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: false,
    canReadThreadSnapshot: false,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: false,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: false,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: false,
    streamsReasoning: false,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: false,
  },
  tools: {
    exposesToolItemIds: false,
    emitsToolStarted: false,
    emitsToolCompleted: false,
    emitsToolOutput: false,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: false,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: false,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: false,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "none",
    nativeTurnIds: "none",
    nativeItemIds: "none",
    nativeRequestIds: "none",
  },
  runtimePolicy: { enforcement: "native" },
};

const unsupported = () =>
  Effect.fail(
    new Adapter.ProviderAdapterProtocolError({
      driver,
      detail: "Operation unavailable for a single private Builder edit",
    }),
  );

const make = Effect.gen(function* () {
  const broker = yield* Broker.make;
  return Adapter.ProviderAdapter.of({
    driver,
    instanceId,
    getCapabilities: Effect.fn("BuilderAdapter.getCapabilities")(() =>
      Effect.succeed(capabilities),
    ),
    planSelectionTransition: Effect.fn("BuilderAdapter.planSelectionTransition")(() =>
      Effect.succeed({ type: "reject" as const, reason: "A private Builder cannot change model." }),
    ),
    openSession: Effect.fn("BuilderAdapter.openSession")(function* (
      input: Adapter.ProviderAdapterOpenSessionInput,
    ) {
      const { providerSessionId, threadId } = input;
      const cwd = input.runtimePolicy.cwd;
      if (
        !cwd ||
        input.runtimePolicy.runtimeMode !== "approval-required" ||
        input.parentThreadId ||
        input.modelSelection.instanceId !== instanceId ||
        input.modelSelection.model !== model
      )
        return yield* unsupported();
      const scope = yield* Effect.scope;
      const now = yield* DateTime.now;
      const events = yield* Queue.unbounded<Adapter.ProviderAdapterEvent>();
      const answer = yield* Deferred.make<boolean>();
      const requestId = RuntimeRequestId.make("bob-edit-" + providerSessionId);
      let active: { id: ProviderTurnId; worker: Fiber.Fiber<void> } | undefined;
      const send = (event: Adapter.ProviderAdapterEvent) => Queue.offer(events, event);
      return {
        driver,
        instanceId,
        providerSessionId,
        providerSession: {
          id: providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd,
          model,
          capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.fromQueue(events),
        ensureThread: (next) =>
          next.threadId !== threadId
            ? unsupported()
            : Effect.succeed({
                id: ProviderThreadId.make("bob-builder-" + threadId),
                driver,
                providerInstanceId: instanceId,
                providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "idle" as const,
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }),
        resumeThread: unsupported,
        steerTurn: unsupported,
        forkThread: unsupported,
        rollbackThread: unsupported,
        readThreadSnapshot: unsupported,
        startTurn: Effect.fn("BuilderAdapter.startTurn")(function* (
          turn: Adapter.ProviderAdapterTurnInput,
        ) {
          if (active || turn.threadId !== threadId || turn.providerThread.appThreadId !== threadId)
            return yield* unsupported();
          const { grant, run } = yield* broker.prepare(turn).pipe(
            Effect.mapError(
              (cause) =>
                new Adapter.ProviderAdapterProtocolError({
                  driver,
                  cause,
                  detail: "Private assignment is unavailable or no longer authorized",
                }),
            ),
          );
          const providerThreadId = turn.providerThread.id;
          const providerTurnId = ProviderTurnId.make("bob-edit-" + turn.attemptId);
          const startedAt = yield* DateTime.now;
          const nodeId = NodeId.make(requestId);
          const common = {
            threadId,
            runId: turn.runId,
            providerThreadId,
            providerTurnId,
            nativeItemRef: null,
            status: "waiting" as const,
            startedAt,
            completedAt: null,
          };
          yield* send({
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              id: providerTurnId,
              providerThreadId,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: null,
              ordinal: turn.providerTurnOrdinal,
              status: "running",
              startedAt,
              completedAt: null,
            },
          });
          yield* send({
            type: "node.updated",
            driver,
            node: {
              ...common,
              id: nodeId,
              parentNodeId: turn.rootNodeId,
              rootNodeId: turn.rootNodeId,
              kind: "user_input_request",
              countsForRun: false,
              runtimeRequestId: requestId,
              checkpointScopeId: null,
            },
          });
          yield* send({
            type: "runtime_request.updated",
            driver,
            threadId,
            runtimeRequest: {
              id: requestId,
              nodeId,
              providerTurnId,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "live", providerSessionId },
              createdAt: startedAt,
              resolvedAt: null,
            },
          });
          yield* send({
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...common,
              id: TurnItemId.make(requestId),
              nodeId,
              parentItemId: null,
              ordinal: 1,
              type: "user_input_request",
              title: null,
              requestId,
              updatedAt: startedAt,
              questions: [
                {
                  id: "edit",
                  header: "Private documentation edit",
                  required: true,
                  allowCustomAnswer: false,
                  question: `Send the assignment and ${grant.path} to OpenAI (${model}) for one private edit? The limit is ${grant.maxCostCents} US cents for ${grant.payerId}.`,
                  options: [
                    {
                      label: "Approve",
                      value: "approve",
                      description: "Make the one approved edit without publishing.",
                    },
                    {
                      label: "Decline",
                      value: "decline",
                      description: "Stop before sending any source or spending.",
                    },
                  ],
                },
              ],
            },
          });
          const terminal = {
            type: "turn.terminal" as const,
            driver,
            providerThreadId,
            providerTurnId,
            runOrdinal: turn.runOrdinal,
            threadDisposition: "broken" as const,
          };
          const worker = yield* Deferred.await(answer).pipe(
            Effect.flatMap((approved) =>
              approved
                ? run().pipe(Effect.as("completed" as const))
                : Effect.succeed("cancelled" as const),
            ),
            Effect.matchEffect({
              onFailure: () =>
                send({
                  ...terminal,
                  status: "failed",
                  failureItemOrdinal: 2,
                  failure: {
                    class: "provider_error",
                    message: "Private edit held. Reconcile the original usage and grant.",
                    code: "BuilderHeld",
                    retryable: false,
                  },
                }),
              onSuccess: (status) => send({ ...terminal, status, failure: null }),
            }),
            Effect.asVoid,
            Effect.forkIn(scope),
          );
          active = { id: providerTurnId, worker };
        }),
        respondToRuntimeRequest: Effect.fn("BuilderAdapter.respond")(function* (
          response: Adapter.ProviderAdapterRuntimeRequestResponseInput,
        ) {
          const decision = response.answers?.edit;
          if (
            !active ||
            response.requestId !== requestId ||
            (decision !== "approve" && decision !== "decline") ||
            !(yield* Deferred.succeed(answer, decision === "approve"))
          )
            return yield* unsupported();
        }),
        interruptTurn: Effect.fn("BuilderAdapter.interrupt")(function* (
          interrupt: Adapter.ProviderAdapterInterruptInput,
        ) {
          if (!active || interrupt.providerTurnId !== active.id) return yield* unsupported();
          yield* Fiber.interrupt(active.worker);
          if (!Exit.hasInterrupts(yield* Fiber.await(active.worker))) return;
          yield* send({
            type: "turn.terminal",
            driver,
            providerThreadId: interrupt.providerThread.id,
            providerTurnId: active.id,
            runOrdinal: 1,
            status: "interrupted",
            failure: null,
            threadDisposition: "broken",
          });
        }),
      } satisfies Adapter.ProviderAdapterSessionRuntime;
    }),
  });
});

// A private Bob admission owns this adapter. It is never a selectable CLI
// provider, never advertised for general work and never resolved from settings.
export const layer = Layer.effect(
  Registry.ProviderAdapterRegistryV2,
  Effect.gen(function* () {
    const host = yield* Registry.ProviderAdapterRegistryV2;
    const adapter = yield* make;
    const settings = yield* Settings.ServerSettingsService;
    const sql = yield* SqlClient.SqlClient;
    const active = Effect.gen(function* () {
      if (!allowed(settings) || (yield* host.list()).includes(instanceId)) return false;
      const live = yield* settings.getSettings;
      return (
        !live.providerInstances[instanceId] &&
        Object.values(live.projectSettingsOverrides).some(
          (project) => project?.providerInstances?.[instanceId]?.enabled === true,
        )
      );
    }).pipe(Effect.orElseSucceed(() => false));
    return Registry.ProviderAdapterRegistryV2.of({
      ...host,
      get: Effect.fn("BuilderAdapter.get")(function* (id: typeof instanceId) {
        if (id !== instanceId) return yield* host.get(id);
        if (yield* active) return adapter;
        // An ordinary provider can own this name. If registration changed
        // after admission, never hand it the private assignment.
        const ordinary = yield* host.get(id);
        return {
          ...ordinary,
          openSession: Effect.fn("BuilderAdapter.openOrdinary")(function* (
            input: Adapter.ProviderAdapterOpenSessionInput,
          ) {
            const [admitted] = yield* sql`SELECT request_id FROM bob_builder_usage
              WHERE thread_id=${input.threadId}`.pipe(Effect.orElseSucceed(() => [true]));
            if (admitted) return yield* unsupported();
            return yield* ordinary.openSession(input);
          }),
        };
      }),
      ...(host.getMetadata
        ? {
            getMetadata: (id) =>
              id !== instanceId
                ? host.getMetadata!(id)
                : Effect.flatMap(active, (enabled) =>
                    enabled
                      ? Effect.succeed({
                          driver,
                          continuationKey: "bob-private-builder-v1",
                          enabled: true,
                          capabilities,
                        })
                      : host.getMetadata!(id),
                  ),
          }
        : {}),
    });
  }),
).pipe(Layer.provide(Bob.configurationLayer));
