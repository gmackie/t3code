import { assert, it } from "@effect/vitest";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerConfig from "../config.ts";
import * as Settings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Registry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as Bob from "./BobCoordination.ts";
import * as Admission from "./ExecutionAdmission.ts";
import * as Receipts from "./ExecutionReceipts.ts";
import * as Publish from "./ExecutionPublish.ts";
import * as BuilderAdapter from "./BuilderAdapter.ts";
import { instanceId, model } from "./BuilderPolicy.ts";
import { canonical, digest } from "./ExecutionPolicy.ts";

const projectId = ProjectId.make("docs");
const environmentId = EnvironmentId.make("env-local");
const settings = {
  projectSettingsOverrides: {
    [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
  },
};
const modelSelection = { instanceId, model };
const target = {
  environmentId,
  projectId,
  repository: { integrationId: "forgejo", repositoryId: "demo/guide" },
};
const terms = {
  priceId: "fixture-quote",
  payerId: "fixture",
  inputMicrosPerToken: 1,
  outputMicrosPerToken: 2,
  expiresAt: "2099-01-01T00:00:00Z",
};
const layer = ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer));

it.live.each([
  "edit",
  "decline",
  "symlink",
  "registered",
  "disallowed",
  "policy-withdrawn",
  "dirty",
  "dirty-during-count",
  "extra-file",
  "wrong-contents",
  "wrong-mode",
  "over-limit",
  "overage",
  "lost-response",
  "revoked",
  "cancel",
] as const)(
  "keeps one private Builder checkpoint and charge bound to the original Bob thread · %s",
  (scenario) =>
    Effect.gen(function* () {
      const runner = yield* ProcessRunner.ProcessRunner;
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "bob-private-" }),
      );
      const cwd = root + "/source";
      yield* fs.makeDirectory(cwd);
      const git = Effect.fnUntraced(function* (args: string[]) {
        const result = yield* runner.run({ command: "git", args, cwd });
        assert.equal(result.code, 0, result.stderr);
        return result.stdout.trim();
      });
      yield* git(["init", "-q", "-b", "main", "--template="]);
      yield* fs.writeFileString(cwd + "/README.md", "Original guide\n");
      yield* fs.writeFileString(cwd + "/NOTES.md", "outside-scope-marker\n");
      yield* git(["add", "README.md", "NOTES.md"]);
      yield* git([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "base",
      ]);
      const baseRevision = yield* git(["rev-parse", "HEAD"]);
      const builder = {
        path: "README.md",
        baseRevision,
        currency: "USD",
        ...terms,
        maxInputTokens: 8_000,
        maxOutputTokens: 2_000,
        maxCostCents: 2,
      };
      const profile = {
        builder,
        modelSelection,
        subjects: ["owner"],
        publication: { mode: "disabled" },
        runtimeMode: "approval-required",
      };
      const project = {
        target,
        issueProject: {
          integrationId: "kanbanger",
          workspaceId: "w",
          teamId: "t",
          projectId: "p",
        },
      };
      const config = {
        projects: { [projectId]: project },
        executionProfiles: { writer: profile },
      };
      const ordinary = McpToolkitSupport.makeScriptedProviderAdapter({
        instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        model: "test",
        cwd,
        capabilities: ClaudeProviderCapabilities,
        turns: [],
      });
      const policy = {
        organization: "Fixture",
        lockedSettings: [],
        limits: { providers: { allowedDrivers: [ordinary.driver] as const } },
      };
      let restricted = scenario === "disallowed";
      const adapterSettings = Settings.layerTest(settings, {
        ...policy,
        get limits() {
          return restricted ? policy.limits : {};
        },
      });
      const countCheckout = yield* Deferred.make<string>();
      const requests: Array<{ url: string; body: string }> = [];
      const submitted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const transport = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            const body =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            requests.push({ url: request.url, body });
            if (request.url.endsWith("/input_tokens")) {
              if (scenario === "policy-withdrawn") restricted = true;
              if (scenario === "dirty-during-count")
                yield* fs
                  .writeFileString(
                    (yield* Deferred.await(countCheckout)) + "/other.txt",
                    "untracked",
                  )
                  .pipe(Effect.orDie);
            }
            if (request.url.endsWith("/responses")) {
              yield* Deferred.succeed(submitted, undefined);
              if (scenario === "cancel" || scenario === "revoked") yield* Deferred.await(release);
            }
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                request.url.endsWith("/input_tokens")
                  ? { input_tokens: scenario === "over-limit" ? 8001 : 120 }
                  : scenario === "lost-response"
                    ? {}
                    : {
                        status: "completed",
                        id: "resp_test",
                        model,
                        usage:
                          scenario === "overage"
                            ? { input_tokens: 8001, output_tokens: 7000 }
                            : { input_tokens: 120, output_tokens: 25 },
                        output: [
                          {
                            type: "message",
                            role: "assistant",
                            content: [{ type: "output_text", text: "Updated guide\n" }],
                          },
                        ],
                      },
              ),
            );
          }),
        ),
      );
      const databaseLayer = SqlitePersistence.layerFromPath(root + "/test.sqlite").pipe(
        Layer.provide(NodeServices.layer),
      );
      const adapterRegistry = BuilderAdapter.layer.pipe(
        Layer.provide(
          Registry.layerFromAdapters(scenario === "registered" ? [ordinary] : [], {
            continuationKeys: { [instanceId]: "ordinary" },
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            transport,
            databaseLayer,
            adapterSettings,
            ServerConfig.layerTest(cwd, root),
          ),
        ),
        Layer.provide(NodeServices.layer),
        Layer.orDie,
      );
      const base = McpToolkitSupport.makeMcpTestBaseLayer({
        homeDirectory: root,
        baseDir: cwd,
        runEffectWorker: true,
        settings,
        databaseLayer,
        adapterRegistry,
      });
      const services = Layer.mergeAll(
        Admission.layer.pipe(
          Layer.provide(
            Settings.layerTest(settings, scenario === "disallowed" ? policy : undefined),
          ),
        ),
        Layer.effect(Receipts.ExecutionReceipts, Receipts.make(false)),
      ).pipe(
        Layer.provideMerge(
          Layer.mergeAll(EnvironmentAuth.layer, Bob.configurationLayer, Publish.layer),
        ),
        Layer.provideMerge(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
        Layer.provideMerge(base),
        Layer.provideMerge(transport),
      );
      yield* Effect.gen(function* () {
        const projects = yield* ProjectService.ProjectService;
        yield* projects.create({
          projectId,
          commandId: CommandId.make("test-project"),
          title: "Docs",
          workspaceRoot: cwd,
          defaultModelSelection: modelSelection,
          scripts: [],
        });
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const filename = stateDir + "/bob-coordination.json";
        yield* fs.writeFileString(filename, canonical(config));
        const session = yield* (yield* SessionStore.SessionStore).issue({
          subject: "owner",
          scopes: ["orchestration:read", "orchestration:operate"],
          method: "bearer-access-token",
        });
        const api = yield* Admission.ExecutionAdmission;
        const query = {
          contractVersion: "1",
          environmentId,
          executionProfileId: "writer",
          target,
        };
        assert.equal(
          (yield* Effect.flip(api.profile("owner", query))).code,
          "CapabilityUnavailable",
        );
        yield* fs.writeFileString(
          stateDir + "/bob-builder.json",
          canonical({ projectId, apiKey: "fixture-only", ...terms }),
          { mode: 0o600 },
        );
        if (scenario === "registered" || scenario === "disallowed") {
          const adapters = yield* Registry.ProviderAdapterRegistryV2;
          if (scenario === "registered") {
            assert.equal((yield* adapters.get(instanceId)).driver, ordinary.driver);
            assert.equal((yield* adapters.getMetadata!(instanceId)).continuationKey, "ordinary");
          } else {
            assert.equal(
              (yield* Effect.flip(adapters.get(instanceId)))._tag,
              "ProviderAdapterRegistryLookupError",
            );
          }
          assert.equal(
            (yield* Effect.flip(api.profile("owner", query))).code,
            "CapabilityUnavailable",
          );
          assert.lengthOf(requests, 0);
          return;
        }
        if (scenario === "edit") {
          assert.equal((yield* Effect.flip(api.profile("bystander", query))).code, "Forbidden");
          const reject = Effect.fnUntraced(function* (override: unknown, code: string) {
            yield* fs.writeFileString(
              filename,
              canonical({ ...config, executionProfiles: { writer: override } }),
            );
            assert.equal((yield* Effect.flip(api.profile("owner", query))).code, code);
          });
          yield* reject(
            { ...profile, builder: { ...builder, maxCostCents: 1 } },
            "CapabilityUnavailable",
          );
          yield* reject(
            { ...profile, builder: { ...builder, payerId: "another-account" } },
            "CapabilityUnavailable",
          );
          yield* reject(
            { ...profile, builder: { ...builder, path: "../README.md" } },
            "InvalidConfiguration",
          );
          yield* reject(
            { ...profile, modelSelection: { ...modelSelection, instanceId: "devReplay" } },
            "CapabilityUnavailable",
          );
          yield* fs.writeFileString(filename, canonical(config));
        }
        const { policyDigest } = yield* api.profile("owner", query);
        const request = {
          contractVersion: "1",
          requestId: "req",
          attemptId: "attempt",
          itemId: "issue",
          planId: "plan",
          planVersion: 1,
          issueSnapshotRef: "snapshot",
          target,
          work: {
            title: "Edit guide",
            instructions: "Correct the guide",
            acceptanceCriteria: ["Change heading"],
          },
          workspace: { baseRevision, branch: "T3CODE-213-fixture" },
          executionProfileId: "writer",
        };
        const submit = () => api.submit("owner", request, "req", session.sessionId, policyDigest);
        assert.equal(
          (yield* Effect.flip(api.submit("owner", request, "req", session.sessionId))).code,
          "PolicyChanged",
        );
        if (scenario === "edit") {
          const stale = {
            ...request,
            workspace: { ...request.workspace, baseRevision: "0".repeat(40) },
          };
          assert.equal(
            (yield* Effect.flip(api.submit("owner", stale, "req", session.sessionId, policyDigest)))
              .code,
            "PolicyChanged",
          );
        }
        const admission = yield* submit();
        const threadId = ThreadId.make(admission.thread.threadId);
        const threads = yield* Threads.ThreadManagementService;
        const events = threads
          .streamDomainEventsFrom(0)
          .pipe(Stream.filter((e) => e.threadId === threadId));
        yield* events.pipe(
          Stream.filter(
            (e) => e.type === "turn-item.updated" && e.payload.type === "user_input_request",
          ),
          Stream.runHead,
        );
        const lookup = { contractVersion: "1", environmentId, requestId: "req" };
        const waiting = yield* api.status("owner", lookup);
        assert.equal(waiting.state, "waiting_for_input");
        assert.lengthOf(requests, 0);
        const control = {
          ...lookup,
          attemptId: admission.attemptId,
          threadId,
          executionId: admission.executionId,
          commandId: "answer",
          action: "answer",
          expectedVersion: waiting.version,
          questionId: waiting.questions[0]!.requestId,
          answers: { edit: scenario === "decline" ? "decline" : "approve" },
          expiresAt: terms.expiresAt,
        };
        const checkout = (yield* threads.getThreadRecords(threadId, [])).thread.worktreePath!;
        yield* Deferred.succeed(countCheckout, checkout);
        if (scenario === "edit") {
          // A losing Stop can leave a durable local intent and a rejected native
          // command. Neither is authority to interrupt the accepted answer.
          const sql = yield* SqlClient.SqlClient;
          const native = "bob-control-" + digest(["owner", "stale-cancel"]);
          yield* sql`INSERT INTO bob_execution_controls
            (command_id, request_id, action, run_id, fingerprint)
            VALUES ('stale-cancel', 'req', 'cancel', ${waiting.runId}, 'ignored')`;
          yield* sql`INSERT INTO orchestration_command_receipts
            (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type)
            VALUES (${native}, 'thread', ${threadId}, ${terms.expiresAt}, 0, 'rejected', 'thread.stop')`;
        }
        if (scenario === "dirty") yield* fs.writeFileString(checkout + "/other.txt", "untracked");
        if (scenario === "symlink") {
          yield* fs.remove(checkout + "/README.md");
          yield* fs.symlink("NOTES.md", checkout + "/README.md");
        }
        const answer = () => api.control("owner", control, "answer", session.sessionId);
        yield* answer();
        yield* answer();
        if (scenario === "cancel" || scenario === "revoked") {
          yield* Deferred.await(submitted);
          const pending = yield* api.status("owner", lookup);
          assert.equal(pending.usage?.state, "unknown");
          if (scenario === "cancel") {
            yield* api.control(
              "owner",
              {
                ...lookup,
                attemptId: admission.attemptId,
                threadId,
                executionId: admission.executionId,
                commandId: "stop",
                action: "cancel",
                expectedVersion: pending.version,
                expiresAt: terms.expiresAt,
              },
              "stop",
              session.sessionId,
            );
          } else {
            yield* fs.remove(stateDir + "/bob-builder.json");
            yield* Deferred.succeed(release, undefined);
          }
        }
        yield* events.pipe(
          Stream.filter(
            (e) =>
              e.type === "checkpoint.captured" &&
              e.payload.status === "ready" &&
              e.payload.runId === waiting.runId,
          ),
          Stream.runHead,
        );
        const tampered =
          scenario === "extra-file" || scenario === "wrong-mode" || scenario === "wrong-contents";
        if (tampered) {
          const records = yield* threads.getThreadRecords(threadId, ["checkpoints"]);
          const ref = records.checkpoints.find(
            (checkpoint) => checkpoint.runId === waiting.runId,
          )!.ref!;
          const run = (args: string[]) =>
            git([
              "-C",
              checkout,
              "-c",
              "user.name=Fixture",
              "-c",
              "user.email=fixture@example.invalid",
              ...args,
            ]);
          if (scenario === "extra-file")
            yield* fs.writeFileString(checkout + "/other.txt", "unrequested");
          if (scenario === "wrong-contents")
            yield* fs.writeFileString(checkout + "/README.md", "Different edit");
          yield* run(["add", "-A"]);
          if (scenario === "wrong-mode") yield* run(["update-index", "--chmod=+x", "README.md"]);
          const tree = yield* run(["write-tree"]);
          const replacement = yield* run([
            "commit-tree",
            tree,
            "-p",
            baseRevision,
            "-m",
            "tampered",
          ]);
          yield* run(["update-ref", ref, replacement]);
        }
        yield* (yield* Receipts.ExecutionReceipts).flush;
        const result = yield* api.status("owner", lookup);
        if (scenario !== "revoked") assert.deepEqual(yield* submit(), admission);
        if (scenario !== "edit") {
          assert.isFalse(
            result.receipt?.evidenceRefs.some((ref) => ref.startsWith("t3-private-candidate:")),
          );
          if (tampered || scenario === "overage") {
            assert.equal(result.receipt?.outcome, "failed");
            assert.equal(result.usage?.state, tampered ? "settled" : "conflict");
            assert.equal(result.usage?.providerRequestId, "resp_test");
            assert.equal(result.usage?.inputTokens, tampered ? 120 : 8001);
            assert.equal(result.usage?.outputTokens, tampered ? 25 : 7000);
            assert.equal(result.usage?.costCents, tampered ? 1 : 3);
            if (scenario === "overage")
              assert.equal(yield* fs.readFileString(checkout + "/README.md"), "Original guide\n");
            assert.lengthOf(requests, 2);
            return;
          }
          assert.equal(
            yield* fs.readFileString(checkout + "/README.md"),
            scenario === "symlink" ? "outside-scope-marker\n" : "Original guide\n",
          );
          assert.equal(yield* fs.readFileString(checkout + "/NOTES.md"), "outside-scope-marker\n");
          assert.equal(
            result.receipt?.outcome,
            scenario === "decline" || scenario === "cancel" ? "cancelled" : "failed",
          );
          const countOnly =
            scenario === "over-limit" ||
            scenario === "policy-withdrawn" ||
            scenario === "dirty-during-count";
          if (
            scenario === "decline" ||
            countOnly ||
            scenario === "symlink" ||
            scenario === "dirty"
          ) {
            assert.lengthOf(requests, countOnly ? 1 : 0);
            assert.equal(result.usage?.state, "settled");
            assert.equal(result.usage?.costCents, 0);
            assert.isNull(result.usage?.providerRequestId);
          } else {
            assert.lengthOf(requests, 2);
            assert.equal(result.usage?.state, scenario === "revoked" ? "settled" : "unknown");
            assert.equal(result.usage?.costCents, scenario === "revoked" ? 1 : null);
          }
          return;
        }
        assert.deepEqual(
          requests.map((r) => r.url),
          [
            "https://api.openai.com/v1/responses/input_tokens",
            "https://api.openai.com/v1/responses",
          ],
        );
        assert.include(requests[1]!.body, "Original guide");
        assert.notInclude(requests[1]!.body, "outside-scope-marker");
        assert.notInclude(requests[1]!.body, "fixture-only");
        assert.include(requests[1]!.body, '"tools":[]');
        assert.include(requests[1]!.body, '"max_output_tokens":2000');
        assert.deepEqual(result.usage, {
          state: "settled",
          priceId: terms.priceId,
          payerId: terms.payerId,
          currency: "USD",
          providerRequestId: "resp_test",
          inputTokens: 120,
          outputTokens: 25,
          costCents: 1,
        });
        assert.equal(result.receipt?.outcome, "succeeded");
        assert.isUndefined(result.receipt?.publishedHead);
        assert.isTrue(
          result.receipt?.evidenceRefs.some((ref) =>
            ref.startsWith("t3-private-candidate:sha256:"),
          ),
        );
        const candidate = result.receipt!.sourceSnapshot.commitSha;
        assert.equal(yield* git(["diff", "--name-only", baseRevision, candidate]), "README.md");
        assert.equal(yield* git(["show", candidate + ":README.md"]), "Updated guide");
        assert.equal(yield* fs.readFileString(cwd + "/README.md"), "Original guide\n");
      }).pipe(Effect.provide(services));
    }).pipe(Effect.scoped, Effect.provide(layer)),
);
