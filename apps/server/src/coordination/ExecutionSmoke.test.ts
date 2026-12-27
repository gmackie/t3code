import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ProjectId,
  ThreadId,
  ProviderDriverKind,
  ProviderInstanceId,
  EnvironmentId,
  EnvironmentHttpApi,
} from "@t3tools/contracts";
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
it.live("reopens the Bob execution routes around a live restricted devReplay question", () =>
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
    const instanceId = ProviderInstanceId.make("devReplay");
    const config = {
      source: "local",
      commandPath: process.execPath,
      commandArgs: [
        yield* path.fromFileUrl(new URL("../../scripts/dev-replay-agent.ts", import.meta.url)),
      ],
    };
    const adapter = yield* makeAcpRegistryAdapter({
      selfInvocation: yield* resolveSelfInvocation(),
      instanceId,
      settings: yield* decode(config),
      environment: { T3_DEV_REPLAY_MAX_DELAY_MS: "20" },
      continuationRequests: { offer: () => Effect.void },
    });
    const projectId = ProjectId.make("bob-test-project");
    const environmentId = EnvironmentId.make("env-local");
    const modelSelection = { instanceId, model: "question" };
    const databaseLayer = SqlitePersistence.layerFromPath(path.join(root, "statev2.sqlite")).pipe(
      Layer.provide(NodeServices.layer),
    );
    const base = McpToolkitSupport.makeMcpTestBaseLayer({
      databaseLayer,
      baseDir: cwd,
      prefix: "bob-execution-",
      runEffectWorker: true,
      settings: {
        providerInstances: {
          [instanceId]: { driver: ProviderDriverKind.make("acpRegistry"), config },
        },
      },
      adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
    });
    const target = {
      projectId,
      environmentId,
      repository: { integrationId: "local", repositoryId: "demo" },
    };
    const profile = {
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
    yield* Effect.gen(function* () {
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
      const session = yield* (yield* SessionStore.SessionStore).issue({
        subject: "bob",
        scopes: ["orchestration:read", "orchestration:operate"],
        method: "bearer-access-token",
      });
      // Give the execution API its own SQLite connection. Keep the orchestrator and
      // provider alive while closing the API, admission service and receipt outbox.
      const open = Effect.gen(function* () {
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
                  ...(pin && route === "requests"
                    ? { "x-bob-policy-digest": pin.policyDigest }
                    : {}),
                },
                body: JSON.stringify(input),
              }),
            ),
          );
          const value = yield* Effect.promise(() => response.json());
          assert.equal(response.status, 200, JSON.stringify(value));
          return value as Routes[K];
        });
        return {
          post,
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
      const first = yield* open.pipe(Scope.provide(firstScope));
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
      const threads = yield* Threads.ThreadManagementService;
      const events = threads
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
      const threadId = ThreadId.make(admission.thread.threadId);
      const checkout = (yield* threads.getThreadRecords(threadId, [])).thread.worktreePath;
      assert.isNotNull(checkout);
      const worktrees = yield* git(["worktree", "list", "--porcelain"]);
      assert.equal(yield* git(["-C", checkout!, "rev-parse", "HEAD"]), baseRevision);
      assert.equal(
        yield* git(["-C", checkout!, "branch", "--show-current"]),
        request.workspace.branch,
      );
      assert.lengthOf(worktrees.match(/^worktree /gm) ?? [], 2);
      yield* Scope.close(firstScope, Exit.void);
      const { post, flush, sql } = yield* open;
      assert.notStrictEqual(sql, first.sql);
      const status = yield* post("requests/status", lookup, undefined, pin);
      assert.deepEqual(status, waiting);
      assert.deepEqual(status.admission, admission);
      assert.deepEqual(yield* post("requests/query", lookup, undefined, pin), admission);
      assert.deepEqual(yield* post("requests", request, "request", pin), admission);
      assert.equal(yield* git(["worktree", "list", "--porcelain"]), worktrees);
      assert.deepEqual(yield* post("requests/status", lookup, undefined, pin), status);
      assert.equal((yield* threads.getThreadRecords(threadId, [])).thread.worktreePath, checkout);
      assert.equal(status.storeId, pin.storeId);
      const question = status.questions[0]!;
      const answer = {
        ...lookup,
        attemptId: admission.attemptId,
        threadId: admission.thread.threadId,
        executionId: admission.executionId,
        commandId: "answer",
        expectedVersion: status.version,
        action: "answer",
        questionId: question.requestId,
        answers: { [question.questions[0]!.id]: "UI flexibility" },
        expiresAt: "2099-01-01T00:00:00Z",
      };
      yield* post("requests/control", answer, "answer", pin);
      // Simulate losing the Bob acknowledgement after the native answer committed.
      yield* sql`UPDATE bob_execution_controls SET acknowledged=0 WHERE command_id='answer'`;
      yield* post("requests/control", answer, "answer", pin);
      yield* events.pipe(
        Stream.filter(
          (event) =>
            event.type === "checkpoint.captured" &&
            event.payload.status === "ready" &&
            event.payload.runId === status.runId,
        ),
        Stream.runHead,
      );
      yield* flush;
      const final = yield* post("requests/status", lookup, undefined, pin);
      assert.equal(final.receipt?.outcome, "succeeded");
      assert.equal(final.runId, waiting.runId);
      assert.deepEqual(final.admission, admission);
      const [counts] = yield* sql`SELECT
        (SELECT count(*) FROM bob_execution_admissions) AS admissions,
        (SELECT count(*) FROM orchestration_v2_projection_threads) AS threads,
        (SELECT count(*) FROM orchestration_v2_projection_runs) AS runs,
        (SELECT count(*) FROM bob_execution_controls WHERE acknowledged=1) AS controls,
        (SELECT count(*) FROM bob_execution_receipts) AS receipts`;
      assert.deepEqual(counts, { admissions: 1, threads: 1, runs: 1, controls: 1, receipts: 1 });
      assert.isUndefined(final.receipt?.publishedHead);
      assert.equal(final.receipt?.thread.threadId, admission.thread.threadId);
      assert.isTrue(
        final.receipt?.evidenceRefs.some((ref) => ref.startsWith("t3-private-candidate:sha256:")),
      );
    }).pipe(Effect.provide(ctx));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
