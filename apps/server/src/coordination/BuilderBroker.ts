import { BobExecutionRequest } from "@t3tools/contracts/bobContract";
import { BobCoordinationError, type BobBuilderUsage } from "@t3tools/contracts/bobCoordination";
import type { ProviderAdapterTurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Bob from "./BobCoordination.ts";
import * as Builder from "./BuilderPolicy.ts";
import { boundToProject, canonical, denied, digest, makeSessionCheck } from "./ExecutionPolicy.ts";

const requestFromJson = Schema.decodeEffect(Schema.fromJsonString(BobExecutionRequest));
const countResponse = Schema.decodeUnknownEffect(Schema.Struct({ input_tokens: Schema.Int }));
const usageResponse = Schema.decodeUnknownEffect(
  Schema.Struct({
    id: Schema.String.check(Schema.isPattern(/^resp_[a-zA-Z0-9_-]{1,123}$/)),
    model: Schema.Literal(Builder.model),
    usage: Schema.Struct({ input_tokens: Schema.Int, output_tokens: Schema.Int }),
  }),
);
const editResponse = Schema.decodeUnknownEffect(
  Schema.Struct({
    status: Schema.Literal("completed"),
    output: Schema.Array(
      Schema.Struct({
        type: Schema.Literal("message"),
        role: Schema.Literal("assistant"),
        content: Schema.Array(
          Schema.Struct({
            type: Schema.Literal("output_text"),
            text: Schema.String,
          }),
        ).check(Schema.isMinLength(1), Schema.isMaxLength(1)),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(1)),
  }),
);

const refused = () =>
  new BobCoordinationError({
    status: 409,
    code: "BuilderHeld",
    message:
      "The private edit could not be completed. Reconcile the original request before retrying.",
  });

// Only the admitted work and the exact Git blob leave the host. Runtime messages,
// workspace credentials, local tool configuration and MCP metadata are ignored.
export const make = Effect.gen(function* () {
  const config = yield* Bob.BobConfiguration;
  const check = yield* Builder.makeCheck;
  const session = yield* makeSessionCheck;
  const sql = yield* SqlClient.SqlClient;
  const http = yield* HttpClient.HttpClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const prepare = Effect.fn("BuilderBroker.prepare")(function* (turn: ProviderAdapterTurnInput) {
    const cwd = turn.appThread.worktreePath;
    if (
      !cwd ||
      turn.threadId !== turn.appThread.id ||
      turn.runtimePolicy.cwd !== cwd ||
      turn.runtimePolicy.runtimeMode !== "approval-required" ||
      turn.runtimePolicy.workspace?.extraRoots.length ||
      turn.runOrdinal !== 1 ||
      turn.resume ||
      turn.restartContinuationOfRunId
    )
      return yield* denied();
    const [row] = yield* sql<{
      request_id: string;
      owner: string;
      session_id: string;
      request_json: string;
      policy_digest: string;
    }>`
      SELECT a.request_id,a.owner,a.session_id,a.request_json,a.policy_digest
      FROM bob_execution_admissions a JOIN bob_builder_usage b ON a.request_id=b.request_id
      WHERE b.thread_id=${turn.threadId} AND b.claimed=0`;
    if (!row) return yield* denied();
    const request = yield* requestFromJson(row.request_json);
    if (request.target.projectId !== turn.appThread.projectId) return yield* denied();
    const accepted = Effect.fn("BuilderBroker.accepted")(function* (action: "answer" | "cancel") {
      const controls = yield* sql<{ command_id: string; acknowledged: number }>`
        SELECT command_id,acknowledged FROM bob_execution_controls
        WHERE request_id=${row.request_id} AND run_id=${turn.runId} AND action=${action}`;
      if (action === "cancel" && controls.some((control) => control.acknowledged)) return true;
      if (controls.length === 0) return false;
      const commands = controls.map(
        (control) => "bob-control-" + digest([row.owner, control.command_id]),
      );
      const [receipt] = yield* sql`SELECT command_id FROM orchestration_command_receipts
        WHERE ${sql.in("command_id", commands)} AND aggregate_id=${turn.threadId}
        AND command_type=${action === "answer" ? "runtime-request.respond" : "thread.stop"}
        AND status='accepted'`;
      return receipt !== undefined;
    });
    const authorize = Effect.fn("BuilderBroker.authorize")(function* () {
      const current = yield* config.read;
      const profile = current.executionProfiles[request.executionProfileId];
      if (
        !profile?.builder ||
        !profile.subjects?.includes(row.owner) ||
        !boundToProject(current, request) ||
        profile.builder.baseRevision !== request.workspace.baseRevision ||
        canonical(profile.modelSelection) !== canonical(turn.modelSelection) ||
        digest(profile) !== row.policy_digest
      )
        return yield* denied();
      yield* session(row.owner, row.session_id, false);
      if (yield* accepted("cancel")) return yield* denied();
      return { grant: profile.builder, key: yield* check(profile, request.target.projectId) };
    });
    const { grant } = yield* authorize();
    const dest = path.join(cwd, grant.path);
    const git = Effect.fn("BuilderBroker.git")(
      function* (args: string[], input?: Uint8Array) {
        const child = yield* spawner.spawn(
          ChildProcess.make(
            "git",
            [
              "--no-replace-objects",
              "--no-optional-locks",
              "-c",
              "core.hooksPath=/dev/null",
              "-c",
              "core.fsmonitor=false",
              "-c",
              "protocol.allow=never",
              ...args,
            ],
            {
              cwd,
              extendEnv: false,
              env: {
                PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
                GIT_CONFIG_GLOBAL: "/dev/null",
                GIT_CONFIG_NOSYSTEM: "1",
                GIT_NO_LAZY_FETCH: "1",
              },
              stdin: input ? Stream.make(input) : "ignore",
              stderr: "ignore",
            },
          ),
        );
        const output = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
        if ((yield* child.exitCode) !== 0) return yield* denied();
        return output;
      },
      Effect.scoped,
      Effect.timeout("10 seconds"),
    );
    const source = Effect.fn("BuilderBroker.source")(function* () {
      const stat = yield* fs.lstat(dest);
      if (
        stat.type !== "File" ||
        stat.size > 262144n ||
        (yield* fs.realPath(cwd)) !== cwd ||
        (yield* fs.realPath(dest)) !== dest ||
        (yield* git(["rev-parse", "--verify", "HEAD"])).trim() !== grant.baseRevision ||
        (yield* git(["symbolic-ref", "--short", "HEAD"])).trim() !== request.workspace.branch ||
        !(yield* git(["ls-tree", grant.baseRevision, "--", grant.path])).startsWith(
          "100644 blob ",
        ) ||
        (yield* git([
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          "--ignore-submodules=none",
        ])) !== ""
      )
        return yield* denied();
      const content = yield* fs.readFileString(dest);
      if (
        !content ||
        content.includes("\0") ||
        content !== (yield* git(["cat-file", "blob", grant.baseRevision + ":" + grant.path]))
      )
        return yield* denied();
      return content;
    });
    const run = Effect.fn("BuilderBroker.run")(
      function* () {
        if (!(yield* accepted("answer"))) return yield* denied();
        const original = yield* source();
        const prompt = {
          model: Builder.model,
          instructions:
            "Return the complete edited Markdown file as plain text. Change only what the approved assignment requires. Do not include commentary or code fences around the file.",
          input: canonical({ assignment: request.work, path: grant.path, markdown: original }),
        };
        const post = Effect.fn("BuilderBroker.post")(function* (
          key: Redacted.Redacted<string>,
          count: boolean,
        ) {
          const endpoint = "https://api.openai.com/v1/responses";
          const response = yield* HttpClientRequest.post(
            count ? endpoint + "/input_tokens" : endpoint,
          ).pipe(
            HttpClientRequest.bearerToken(Redacted.value(key)),
            HttpClientRequest.setHeader("X-Client-Request-Id", digest([row.request_id, count])),
            HttpClientRequest.bodyJson(
              count
                ? prompt
                : { ...prompt, store: false, tools: [], max_output_tokens: grant.maxOutputTokens },
            ),
            Effect.flatMap(http.execute),
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          );
          if (response.status !== 200) return yield* refused();
          return yield* response.json;
        }, Effect.timeout("90 seconds"));
        const count = yield* countResponse(yield* post((yield* authorize()).key, true));
        if (count.input_tokens < 1 || count.input_tokens > grant.maxInputTokens)
          return yield* denied();
        if ((yield* source()) !== original) return yield* denied();
        const key = (yield* authorize()).key;
        // Claim before the only billable operation. Losing the response leaves the
        // charge unknown on disk, even if the process dies before sending it.
        const [claimed] =
          yield* sql`UPDATE bob_builder_usage SET claimed=1,usage_json=${canonical(Builder.initialUsage(grant, true))}
          WHERE request_id=${row.request_id} AND claimed=0 RETURNING request_id`;
        if (!claimed) return yield* denied();
        const response = yield* post(key, false);
        const { id, usage } = yield* usageResponse(response);
        const conflict =
          usage.input_tokens < 1 ||
          usage.input_tokens > grant.maxInputTokens ||
          usage.output_tokens < 0 ||
          usage.output_tokens > grant.maxOutputTokens;
        const cents = Builder.charge(grant, usage.input_tokens, usage.output_tokens);
        const settlement: BobBuilderUsage = {
          ...Builder.initialUsage(grant, false),
          state: conflict ? "conflict" : "settled",
          providerRequestId: id,
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
          costCents: Number.isSafeInteger(cents) && cents >= 0 ? cents : null,
        };
        yield* sql`UPDATE bob_builder_usage SET usage_json=${canonical(settlement)} WHERE request_id=${row.request_id}`;
        if (conflict) return yield* refused();
        const value = (yield* editResponse(response)).output[0]!.content[0]!.text;
        const bytes = new TextEncoder().encode(value);
        if (!value.trim() || value === original || value.includes("\0") || bytes.length > 262144)
          return yield* refused();
        // Pin the intended Git blob from the provider's bytes, independently
        // of the workspace and of whatever the checkpoint later captures.
        const outputOid = (yield* git(["hash-object", "--no-filters", "--stdin"], bytes)).trim();
        if (!/^[a-f0-9]{40}$/.test(outputOid)) return yield* denied();
        if ((yield* source()) !== original) return yield* denied();
        const file = yield* fs.makeTempFileScoped({ directory: cwd, prefix: ".bob-" });
        yield* fs.writeFile(file, bytes);
        const [pinned] = yield* sql`UPDATE bob_builder_usage
          SET approved_path=${grant.path},output_oid=${outputOid}
          WHERE request_id=${row.request_id} AND claimed=1 AND output_oid IS NULL RETURNING request_id`;
        if (!pinned) return yield* denied();
        yield* authorize();
        yield* fs.rename(file, dest);
      },
      Effect.scoped,
      Effect.mapError(refused),
    );
    return { grant, run };
  }, Effect.mapError(refused));
  return { prepare };
});
