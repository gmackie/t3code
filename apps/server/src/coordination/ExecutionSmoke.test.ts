import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  EnvironmentId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { AcpRegistryDriver } from "@t3tools/provider-acp-registry/server/driver";
import { makeAcpRegistryAdapter } from "@t3tools/provider-acp-registry/testing";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type {
  BobProfileResult,
  SubmitExecutionOutput,
  BobExecutionStatus,
  BobControlResult,
} from "@t3tools/contracts/bobCoordination";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Context from "effect/Context";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as Etag from "effect/http/Etag";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerConfig from "../config.ts";
import * as Bob from "./BobCoordination.ts";
import * as Admission from "./ExecutionAdmission.ts";
import * as Receipts from "./ExecutionReceipts.ts";
import * as Publish from "./ExecutionPublish.ts";
import * as Builder from "./BuilderPolicy.ts";
import * as BuilderAdapter from "./BuilderAdapter.ts";
import * as Settings from "../serverSettings.ts";
import * as HttpClient from "effect/http/HttpClient";
import * as Http from "./http.ts";

class ExecutionTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.execution,
) {}
const layer = Layer.mergeAll(
  DocumentText.layer,
  AcpRegistryRuntimeCoordinator.layer,
  AcpRegistrySupport.layerFromHost.pipe(Layer.provide(FetchHttpClient.layer)),
  ProcessRunner.layer,
).pipe(Layer.provideMerge(AdapterHarness.testLayer()));
const decode = Schema.decodeEffect(AcpRegistryDriver.configSchema);
it.live.each([
  {
    restart: "collision",
    description: "recovers an ordinary provider question under the same private instance name",
  },
  {
    restart: "api",
    description: "recovers a restricted devReplay question after restarting the API",
  },
  {
    restart: "server",
    description: "recovers a restricted devReplay question after restarting the server",
  },
  {
    restart: "controls",
    description: "confirms pause, drain, prompted replay and actual cancellation",
  },
  { restart: "builder", description: "retires an unclaimed private Builder approval on restart" },
  { restart: "workspace", description: "fails unbound worktree preparation without charging" },
  {
    restart: "answer",
    description: "holds the accepted answer after a second crash and cancels without resending",
  },
  {
    restart: "child",
    description: "cancels both recovered questions and the delegated child atomically",
  },
  { restart: "cancel", description: "cancels the recovered question without starting another run" },
] as const)("$description", ({ restart }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runner = yield* ProcessRunner.ProcessRunner;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "bob-smoke-" }));
    const cwd = path.join(root, "repo");
    yield* fs.makeDirectory(cwd);
    const git = Effect.fnUntraced(function* (args: string[]) {
      const result = yield* runner.run({ command: "git", args, cwd });
      assert.equal(result.code, 0, result.stderr);
      return result.stdout.trim();
    });
    yield* git(["init", "-q", "-b", "main", "--template="]);
    yield* git([
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "base",
    ]);
    const baseRevision = yield* git(["rev-parse", "HEAD"]);
    const isBuilder = restart === "builder" || restart === "workspace";
    const instanceId =
      restart === "collision" ? Builder.instanceId : ProviderInstanceId.make("devReplay");
    const config = {
      source: "local",
      commandPath: process.execPath,
      commandArgs: [
        yield* path.fromFileUrl(new URL("../../scripts/dev-replay-agent.ts", import.meta.url)),
      ],
    };
    const projectId = ProjectId.make("bob-test-project");
    const environmentId = EnvironmentId.make("env-local");
    const modelSelection = isBuilder
      ? { instanceId: Builder.instanceId, model: Builder.model }
      : { instanceId, model: "question" };
    const terms = {
      priceId: "test-price",
      payerId: "test-payer",
      inputMicrosPerToken: 1,
      outputMicrosPerToken: 2,
      expiresAt: "2099-01-01T00:00:00Z",
    };
    const serverSettings = {
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("acpRegistry"), config },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [Builder.instanceId]: { enabled: true } } },
      },
    };
    const databaseLayer = SqlitePersistence.layerFromPath(path.join(root, "statev2.sqlite")).pipe(
      Layer.provide(NodeServices.layer),
    );
    const target = {
      projectId,
      environmentId,
      repository: { integrationId: "local", repositoryId: "demo" },
    };
    const profile = {
      ...(isBuilder
        ? {
            builder: {
              path: "README.md",
              baseRevision,
              currency: "USD",
              ...terms,
              maxInputTokens: 8000,
              maxOutputTokens: 2000,
              maxCostCents: 2,
            },
          }
        : {}),
      modelSelection,
      runtimeMode: "approval-required",
      subjects: ["bob"],
      publication: { mode: "disabled" },
    };
    const settings = {
      projects: {
        [projectId]: {
          target,
          issueProject: {
            integrationId: "test",
            workspaceId: "test",
            projectId: "test",
            teamId: "demo",
          },
        },
      },
      executionProfiles: { planner: profile },
    };
    const openServer = Effect.fnUntraced(function* (runEffectWorker = true) {
      const adapter = yield* makeAcpRegistryAdapter({
        selfInvocation: yield* resolveSelfInvocation(),
        instanceId,
        settings: yield* decode(config),
        environment: { T3_DEV_REPLAY_MAX_DELAY_MS: "20" },
        continuationRequests: { offer: () => Effect.void },
      });
      const registry = ProviderAdapterRegistry.layerFromAdapters([adapter]);
      const base = McpToolkitSupport.makeMcpTestBaseLayer({
        databaseLayer,
        baseDir: cwd,
        prefix: "bob-execution-",
        recoverOnStartup: true,
        homeDirectory: root,
        runEffectWorker,
        settings: serverSettings,
        adapterRegistry: isBuilder
          ? BuilderAdapter.layer.pipe(
              Layer.provide(registry),
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(
                    HttpClient.HttpClient,
                    HttpClient.make(() => Effect.die("No model traffic expected")),
                  ),
                  databaseLayer,
                  Settings.layerTest(serverSettings),
                  ServerConfig.layerTest(cwd, root),
                ),
              ),
              Layer.provide(NodeServices.layer),
              Layer.orDie,
            )
          : registry,
      });
      const dependencies = Layer.mergeAll(
        Bob.configurationLayer,
        Layer.fresh(ThreadLaunch.layer),
        EnvironmentAuth.layer,
        HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak)),
        Publish.layer,
      ).pipe(
        Layer.provideMerge(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
        Layer.provideMerge(base),
        Layer.provideMerge(FetchHttpClient.layer),
      );
      const ctx = yield* Layer.build(dependencies);
      const services = Layer.mergeAll(
        Admission.layer,
        Layer.effect(Receipts.ExecutionReceipts, Receipts.make(false)),
        AuthHttp.layerAuthenticatedAuth,
      ).pipe(
        Layer.provideMerge(Layer.fresh(databaseLayer)),
        Layer.provide(Layer.succeedContext(ctx)),
      );
      return { ctx, services };
    });
    const serverScope = yield* Scope.fork(yield* Effect.scope);
    const original = yield* openServer(restart !== "workspace").pipe(Scope.provide(serverScope));
    const { ctx } = original;
    const session = yield* Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      yield* projects.create({
        projectId,
        commandId: CommandId.make("project-create"),
        title: "Fixture",
        workspaceRoot: cwd,
        defaultModelSelection: modelSelection,
        scripts: [],
      });
      const server = yield* ServerConfig.ServerConfig;
      yield* fs.writeFileString(
        path.join(server.stateDir, "bob-coordination.json"),
        JSON.stringify(settings),
      );
      if (isBuilder)
        yield* fs.writeFileString(
          path.join(server.stateDir, "bob-builder.json"),
          JSON.stringify({ projectId, ...terms, apiKey: "fixture-only" }),
          { mode: 0o600 },
        );
      return yield* (yield* SessionStore.SessionStore).issue({
        subject: "bob",
        scopes: ["orchestration:read", "orchestration:operate"],
        method: "bearer-access-token",
      });
    }).pipe(Effect.provide(ctx));
    const open = Effect.fnUntraced(function* ({ ctx, services }: typeof original) {
      const current = yield* Layer.build(services);
      const routes = HttpApiBuilder.layer(ExecutionTestApi).pipe(
        Layer.provide(Http.layer),
        Layer.provide(Layer.succeedContext(current)),
        Layer.provide(Layer.succeedContext(ctx)),
        Layer.provide(NodeServices.layer),
      );
      const web = yield* Effect.acquireRelease(
        Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
        (web) => Effect.promise(() => web.dispose()),
      );
      type Routes = {
        "profiles/query": BobProfileResult;
        requests: SubmitExecutionOutput;
        "requests/query": SubmitExecutionOutput;
        "requests/status": BobExecutionStatus;
        "requests/control": BobControlResult;
      };
      const post = Effect.fnUntraced(function* <K extends keyof Routes>(
        route: K,
        input: unknown,
        key?: string,
        pin?: BobProfileResult,
        expectedConflict?: string,
      ) {
        const response = yield* Effect.promise(() =>
          web.handler(
            new Request("http://127.0.0.1/api/v1/execution/" + route, {
              method: "POST",
              headers: {
                authorization: "Bearer " + session.token,
                "content-type": "application/json",
                ...(key ? { "idempotency-key": key } : {}),
                ...(pin ? { "x-bob-store-id": pin.storeId } : {}),
                ...(pin && route === "requests" ? { "x-bob-policy-digest": pin.policyDigest } : {}),
              },
              body: JSON.stringify(input),
            }),
          ),
        );
        const value = yield* Effect.promise(() => response.json());
        assert.equal(response.status, expectedConflict ? 409 : 200, JSON.stringify(value));
        if (expectedConflict) assert.propertyVal(value, "code", expectedConflict);
        return value as Routes[K];
      });
      return {
        post,
        threads: Context.get(ctx, Threads.ThreadManagementService),
        flush: Context.get(current, Receipts.ExecutionReceipts).flush,
        sql: Context.get(current, SqlClient.SqlClient),
      };
    });
    const request = {
      contractVersion: "1",
      requestId: "request",
      attemptId: "attempt",
      itemId: "item",
      planId: "plan",
      planVersion: 1,
      issueSnapshotRef: "snapshot",
      target,
      work: {
        title: "Planner",
        instructions: "Choose a fixture preference.",
        acceptanceCriteria: ["Choose"],
      },
      workspace: { baseRevision, branch: "BOB-214-isolated" },
      executionProfileId: "planner",
    };
    const firstScope = yield* Scope.fork(yield* Effect.scope);
    const first = yield* open(original).pipe(Scope.provide(firstScope));
    if (restart === "collision") {
      const { threadId } = yield* Context.get(ctx, ThreadLaunch.ThreadLaunchService).launch({
        commandId: CommandId.make("ordinary"),
        projectId,
        title: "Ordinary provider",
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
        workspaceStrategy: { type: "root" },
        initialMessage: { text: "Ask a question", attachments: [] },
      });
      yield* first.threads.streamDomainEventsFrom(0).pipe(
        Stream.filter(
          (e) =>
            e.threadId === threadId &&
            e.type === "turn-item.updated" &&
            e.payload.type === "user_input_request",
        ),
        Stream.runHead,
      );
      yield* Scope.close(firstScope, Exit.void);
      yield* Scope.close(serverScope, Exit.void);
      const reopened = yield* open(yield* openServer());
      const { runtimeRequests } = yield* reopened.threads.getThreadRecords(threadId, [
        "runtimeRequests",
      ]);
      assert.lengthOf(runtimeRequests, 1);
      assert.equal(runtimeRequests[0]?.status, "pending");
      assert.equal(runtimeRequests[0]?.responseCapability.type, "message");
      return;
    }
    const pin = yield* first.post("profiles/query", {
      contractVersion: "1",
      environmentId,
      executionProfileId: "planner",
      target,
    });
    assert.deepEqual(pin.target, target);
    assert.equal(pin.publication, "disabled");
    const admission = yield* first.post("requests", request, "request", pin);
    const lookup = { contractVersion: "1", environmentId, requestId: "request" };
    const threadId = ThreadId.make(admission.thread.threadId);
    const restartBuilder = Effect.fnUntraced(function* (expect: string) {
      yield* Scope.close(firstScope, Exit.void);
      yield* Scope.close(serverScope, Exit.void);
      const reopened = yield* open(yield* openServer());
      yield* reopened.flush;
      const final = yield* reopened.post("requests/status", lookup, undefined, pin);
      assert.lengthOf(final.questions, 0);
      assert.equal(final.state, expect);
      assert.equal(final.receipt?.outcome, expect);
      assert.equal(final.usage?.state, "settled");
      assert.equal(final.usage?.costCents, 0);
      assert.lengthOf((yield* reopened.threads.getThreadRecords(threadId, ["runs"])).runs, 1);
      assert.deepEqual(yield* reopened.post("requests", request, "request", pin), admission);
    });
    if (restart === "workspace") {
      const record = yield* first.threads.getThreadRecords(threadId, ["runs"]);
      assert.equal(record.runs[0]?.status, "preparing");
      assert.isNull(record.thread.worktreePath);
      yield* restartBuilder("failed");
      return;
    }
    const events = first.threads
      .streamDomainEventsFrom(0)
      .pipe(Stream.filter((event) => event.threadId === admission.thread.threadId));
    yield* events.pipe(
      Stream.filter(
        (event) =>
          event.type === "turn-item.updated" && event.payload.type === "user_input_request",
      ),
      Stream.runHead,
    );
    const waiting = yield* first.post("requests/status", lookup, undefined, pin);
    assert.equal(waiting.state, "waiting_for_input");
    if (restart === "builder") {
      yield* restartBuilder("cancelled");
      return;
    }
    let child: ThreadId | undefined;
    if (restart === "child") {
      const parent = (yield* first.threads.getThreadRecords(threadId, ["runs"])).runs[0]!;
      yield* first.threads.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("child"),
        parentThreadId: threadId,
        parentRunId: parent.id,
        parentNodeId: parent.rootNodeId!,
        task: "Ask a question",
        completionWake: "settled_only",
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      child = (yield* first.threads.getThreadRecords(threadId, ["subagents"])).subagents[0]!
        .childThreadId!;
      yield* first.threads.streamDomainEventsFrom(0).pipe(
        Stream.filter(
          (e) =>
            e.threadId === child &&
            e.type === "turn-item.updated" &&
            e.payload.type === "user_input_request",
        ),
        Stream.runHead,
      );
    }
    const checkout = (yield* first.threads.getThreadRecords(threadId, [])).thread.worktreePath;
    assert.isNotNull(checkout);
    const worktrees = yield* git(["worktree", "list", "--porcelain"]);
    assert.equal(yield* git(["-C", checkout!, "rev-parse", "HEAD"]), baseRevision);
    assert.equal(
      yield* git(["-C", checkout!, "branch", "--show-current"]),
      request.workspace.branch,
    );
    assert.lengthOf(worktrees.match(/^worktree /gm) ?? [], 2);
    yield* Scope.close(firstScope, Exit.void);
    const cold = restart !== "api" && restart !== "controls";
    if (cold) yield* Scope.close(serverScope, Exit.void);
    const nextScope = yield* Scope.fork(yield* Effect.scope);
    const { post, flush, sql, threads } = yield* Effect.gen(function* () {
      return yield* open(cold ? yield* openServer(restart !== "answer") : original);
    }).pipe(Scope.provide(nextScope));
    if (child) {
      // Startup settles an interrupted child. Reuse the actual delegated
      // thread for a follow-up while the parent question remains recovered.
      const seq = yield* threads.getThreadEventSequence(child);
      yield* threads.dispatch({
        type: "message.dispatch",
        threadId: child,
        commandId: CommandId.make("ask-again"),
        messageId: MessageId.make("followup"),
        text: "Choose a fixture preference.",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
      });
      yield* threads.streamDomainEventsFrom(seq).pipe(
        Stream.filter(
          (e) =>
            e.threadId === child &&
            e.type === "turn-item.updated" &&
            e.payload.type === "user_input_request" &&
            e.payload.status === "waiting",
        ),
        Stream.runHead,
      );
    }
    yield* flush;
    assert.notStrictEqual(sql, first.sql);
    const status = yield* post("requests/status", lookup, undefined, pin);
    if (!cold) assert.deepEqual(status, waiting);
    else {
      assert.equal(status.state, "waiting_for_input");
      assert.deepEqual(status.questions, waiting.questions);
      assert.isAbove(status.version, waiting.version);
      assert.isNull(status.receipt);
    }
    assert.deepEqual(status.admission, admission);
    assert.deepEqual(yield* post("requests/query", lookup, undefined, pin), admission);
    assert.deepEqual(yield* post("requests", request, "request", pin), admission);
    assert.equal(yield* git(["worktree", "list", "--porcelain"]), worktrees);
    assert.deepEqual(yield* post("requests/status", lookup, undefined, pin), status);
    assert.equal((yield* threads.getThreadRecords(threadId, [])).thread.worktreePath, checkout);
    assert.equal(status.storeId, pin.storeId);
    const question = status.questions[0]!;
    const baseControl = {
      ...lookup,
      expiresAt: "2099-01-01T00:00:00Z",
      executionId: admission.executionId,
      threadId,
      attemptId: admission.attemptId,
    };
    if (restart === "controls" || restart === "cancel" || restart === "child") {
      let current = status;
      const read = () => post("requests/status", lookup, undefined, pin);
      const control = (action: string, commandId: string = action, expectedConflict?: string) =>
        post(
          "requests/control",
          {
            ...baseControl,
            commandId,
            action,
            expectedVersion: current.version,
            ...(action === "resume" ? { checkpointId: current.checkpointId } : {}),
          },
          commandId,
          pin,
          expectedConflict,
        );
      if (restart === "controls") {
        for (const action of ["pause", "drain"]) {
          yield* control(action);
          yield* events.pipe(
            Stream.filter(
              (e) =>
                e.type === "checkpoint.captured" &&
                e.payload.runId === current.runId &&
                e.payload.status === "ready",
            ),
            Stream.runHead,
          );
          current = yield* read();
          assert.equal(current.state, "paused");
          assert.isNotNull(current.checkpointId);
          const checkpoint = (yield* threads.getThreadRecords(threadId, [
            "checkpoints",
          ])).checkpoints.find((c) => c.id === current.checkpointId);
          assert.isString(checkpoint?.ref);
          const ref = checkpoint!.ref!;
          const commit = yield* git(["rev-parse", ref]);
          yield* git(["update-ref", "-d", ref, commit]);
          yield* control("resume", "missing-" + action, "StaleControl");
          yield* git(["update-ref", ref, commit]);
          const extra = path.join(checkout!, "unexpected");
          yield* fs.writeFileString(extra, "untracked");
          yield* control("resume", "changed-" + action, "StaleControl");
          yield* fs.remove(extra);
          const resumed = yield* control("resume", "resume-" + action);
          yield* events.pipe(
            Stream.filter(
              (e) =>
                e.type === "turn-item.updated" &&
                e.payload.type === "user_input_request" &&
                e.payload.runId === resumed.observed.runId,
            ),
            Stream.runHead,
          );
          current = yield* read();
          assert.equal(current.state, "waiting_for_input");
          assert.deepEqual(current.questions[0]?.questions, question.questions);
        }
      }
      if (child) {
        const pending = yield* threads.getThreadRecords(child, ["runtimeRequests"]);
        assert.isTrue(pending.runtimeRequests.some((r) => r.status === "pending"));
        assert.isTrue(
          status.children.some(
            (c) => c.threadId === child && ["running", "waiting", "pending"].includes(c.status),
          ),
          JSON.stringify(status.children),
        );
      }
      yield* control("cancel");
      yield* control("cancel");
      if (child) {
        const active = status.children.find(
          (c) => c.threadId === child && ["running", "waiting", "pending"].includes(c.status),
        )!;
        yield* threads.streamDomainEventsFrom(status.version).pipe(
          Stream.filter(
            (e) =>
              e.threadId === child &&
              e.type === "runtime-request.updated" &&
              e.payload.status !== "pending",
          ),
          Stream.runHead,
        );

        yield* threads.streamDomainEventsFrom(status.version).pipe(
          Stream.filter(
            (e) =>
              e.threadId === threadId &&
              e.type === "subagent.updated" &&
              e.payload.id === active.id &&
              ["cancelled", "interrupted"].includes(e.payload.status),
          ),
          Stream.runHead,
        );
        assert.isFalse(
          (yield* threads.getThreadRecords(child, ["runtimeRequests"])).runtimeRequests.some(
            (r) => r.status === "pending",
          ),
        );
      }
      if (!cold)
        yield* events.pipe(
          Stream.filter(
            (e) =>
              e.type === "checkpoint.captured" &&
              e.payload.runId === current.runId &&
              e.payload.status === "ready",
          ),
          Stream.runHead,
        );
      yield* flush;
      const stopped = yield* read();
      assert.equal(stopped.state, "cancelled");
      assert.lengthOf(stopped.questions, 0);
      assert.equal(stopped.receipt?.outcome, "cancelled");
      assert.equal(stopped.runId, current.runId);
      assert.lengthOf(
        (yield* threads.getThreadRecords(threadId, ["providerTurns"], {
          runningProviderTurnsOnly: true,
        })).providerTurns,
        0,
      );
      return;
    }
    const answer = {
      ...baseControl,
      commandId: "answer",
      expectedVersion: status.version,
      action: "answer",
      questionId: question.requestId,
      answers: { [question.questions[0]!.id]: "UI flexibility" },
    };
    const answered = yield* post("requests/control", answer, "answer", pin);
    if (restart === "answer") {
      yield* Scope.close(nextScope, Exit.void);
      const reopened = yield* open(yield* openServer());
      yield* reopened.flush;
      const held = yield* reopened.post("requests/status", lookup, undefined, pin);
      assert.equal(held.state, "paused");
      assert.isNull(held.receipt);
      assert.equal(held.runId, answered.observed.runId);
      assert.lengthOf(held.questions, 0);
      yield* reopened.post("requests/control", answer, "answer", pin);
      const stop = {
        ...baseControl,
        action: "cancel",
        expectedVersion: held.version,
        commandId: "cancel",
      };
      yield* reopened.post("requests/control", stop, "cancel", pin);
      yield* reopened.post("requests/control", stop, "cancel", pin);
      yield* reopened.flush;
      const stopped = yield* reopened.post("requests/status", lookup, undefined, pin);
      assert.equal(stopped.receipt?.outcome, "cancelled");
      const { runs, providerTurns } = yield* reopened.threads.getThreadRecords(threadId, [
        "runs",
        "providerTurns",
      ]);
      assert.isFalse(runs.some((r) => r.status === "queued"));
      assert.lengthOf(runs, 2);
      assert.lengthOf(providerTurns, 1);
      return;
    }
    // Simulate losing the Bob acknowledgement after the native answer committed.
    yield* sql`UPDATE bob_execution_controls SET acknowledged=0 WHERE command_id='answer'`;
    yield* post("requests/control", answer, "answer", pin);
    yield* post("requests/control", { ...answer, commandId: "late" }, "late", pin, "StaleControl");
    const next = yield* threads.streamDomainEventsFrom(status.version).pipe(
      Stream.filter(
        (event) =>
          event.threadId === threadId &&
          ((event.type === "checkpoint.captured" &&
            event.payload.status === "ready" &&
            event.payload.runId === answered.observed.runId) ||
            (event.type === "turn-item.updated" &&
              event.payload.type === "user_input_request" &&
              event.payload.status === "waiting")),
      ),
      Stream.runHead,
    );
    assert.equal(
      Option.getOrThrow(next).type,
      "checkpoint.captured",
      "a recovered answer must not repeat the question",
    );
    yield* flush;
    const final = yield* post("requests/status", lookup, undefined, pin);
    assert.equal(final.receipt?.outcome, "succeeded");
    assert.equal(final.runId, answered.observed.runId);
    assert.deepEqual(final.admission, admission);
    const [counts] = yield* sql`SELECT
        (SELECT count(*) FROM bob_execution_admissions) AS admissions,
        (SELECT count(*) FROM orchestration_v2_projection_threads) AS threads,
        (SELECT count(*) FROM orchestration_v2_projection_runs) AS runs,
        (SELECT count(*) FROM bob_execution_controls WHERE acknowledged=1) AS controls,
        (SELECT count(*) FROM bob_execution_receipts) AS receipts`;
    assert.deepEqual(counts, {
      admissions: 1,
      threads: 1,
      runs: restart === "api" ? 1 : 2,
      controls: 1,
      receipts: 1,
    });
    assert.isUndefined(final.receipt?.publishedHead);
    assert.equal(final.receipt?.thread.threadId, admission.thread.threadId);
    assert.isTrue(
      final.receipt?.evidenceRefs.some((ref) => ref.startsWith("t3-private-candidate:sha256:")),
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
