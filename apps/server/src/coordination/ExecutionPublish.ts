import type { BobPublicationGrant } from "@t3tools/contracts/bobCoordination";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ProcessRunner from "../processRunner.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

// Only the fixed reason goes on the receipt. Git and forge failures can contain credentials.
export class ExecutionPublishError extends Schema.TaggedError<ExecutionPublishError>()(
  "ExecutionPublishError",
  { reason: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

export interface PublishedPullRequest {
  readonly number: number;
  readonly url: string;
}

const RepositoryRef = Schema.Struct({ integrationId: Schema.String, repositoryId: Schema.String });
export const PublishResult = Schema.Struct({
  publishedHead: Schema.optionalKey(
    Schema.Struct({
      branch: Schema.String,
      commitSha: Schema.String,
      pullRequest: Schema.optionalKey(
        Schema.Struct({
          repository: RepositoryRef,
          number: Schema.Number,
          url: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
  publishSkippedReason: Schema.optionalKey(Schema.String),
});
export type PublishResult = typeof PublishResult.Type;

export interface PublishInput {
  readonly grant: BobPublicationGrant;
  readonly cwd: string;
  readonly branch: string;
  readonly baseRevision: string;
  readonly title: string;
  readonly acceptanceCriteria: ReadonlyArray<string>;
  readonly itemId: string;
  readonly repository: { readonly integrationId: string; readonly repositoryId: string };
}

/** Git and pull request operations the publish step needs, injectable for tests. */
export class ExecutionPublishPort extends Context.Service<
  ExecutionPublishPort,
  {
    /** Runs git in `cwd` and returns trimmed stdout; a non-zero exit fails with `reason`. */
    readonly git: (
      cwd: string,
      args: ReadonlyArray<string>,
      reason: string,
    ) => Effect.Effect<string, ExecutionPublishError>;
    readonly findOpenPullRequest: (input: {
      readonly cwd: string;
      readonly branch: string;
    }) => Effect.Effect<PublishedPullRequest | null, ExecutionPublishError>;
    readonly defaultBranch: (cwd: string) => Effect.Effect<string | null, ExecutionPublishError>;
    readonly createPullRequest: (input: {
      readonly cwd: string;
      readonly branch: string;
      readonly baseBranch: string;
      readonly title: string;
      readonly body: string;
    }) => Effect.Effect<void, ExecutionPublishError>;
  }
>()("t3/coordination/ExecutionPublish/ExecutionPublishPort") {}

const SECRET_PATHSPECS = [
  ":(exclude,glob)**/.env*",
  ":(exclude,glob)**/*.pem",
  ":(exclude,glob)**/*.key",
];
const isSecretPath = (path: string): boolean => {
  const name = path.split("/").at(-1) ?? path;
  return name.startsWith(".env") || name.endsWith(".pem") || name.endsWith(".key");
};
const splitNul = (output: string) => output.split("\0").filter((entry) => entry.length > 0);

/** Paths named by `git status --porcelain=v1 -z`, including both sides of a rename. */
const statusPaths = (output: string): ReadonlyArray<string> => {
  const records = output.split("\0");
  const paths: Array<string> = [];
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    if (record.length < 4) continue;
    paths.push(record.slice(3));
    if (record[0] === "R" || record[0] === "C") paths.push(records[++index] ?? "");
  }
  return paths.filter((path) => path.length > 0);
};

const issueIdentifier = (branch: string): string | null =>
  /(?:^|\/)([A-Z][A-Z0-9]*-\d+)(?=$|[-_/.])/.exec(branch)?.[1] ?? null;

// Forgejo treats this title as a draft, and ForgeGraph merges any other green pull request
// without review. A person removes it.
const asWorkInProgress = (title: string): string =>
  /^(?:wip:|\[wip\])/i.test(title) ? title : `WIP: ${title}`;

// The identity T3 checkpoints use. A host whose git has none could not commit.
const FALLBACK_IDENTITY = [
  ["user.name", "T3 Code"],
  ["user.email", "t3code@users.noreply.github.com"],
] as const;

/** `git -c` options for whatever git cannot name itself; a configured identity wins. */
const identityFallback = Effect.fnUntraced(function* (
  git: (args: ReadonlyArray<string>) => Effect.Effect<string, ExecutionPublishError>,
) {
  const succeeds = (args: ReadonlyArray<string>) =>
    git(args).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  if (
    (yield* succeeds(["var", "GIT_AUTHOR_IDENT"])) &&
    (yield* succeeds(["var", "GIT_COMMITTER_IDENT"]))
  )
    return [];
  const options: Array<string> = [];
  for (const [key, value] of FALLBACK_IDENTITY)
    if (!(yield* succeeds(["config", "--get", key]))) options.push("-c", `${key}=${value}`);
  return options;
});

const publishExecution = Effect.fn("ExecutionPublish.publish")(function* (input: PublishInput) {
  const port = yield* ExecutionPublishPort;
  const git = (args: ReadonlyArray<string>, reason: string) => port.git(input.cwd, args, reason);
  const issue = issueIdentifier(input.branch);
  const grant = input.grant;
  const refused = "publication authority does not match the configured origin or branch";
  if (
    grant?.mode !== "reviewed" ||
    grant.branch !== input.branch ||
    grant.repository.integrationId !== input.repository.integrationId ||
    grant.repository.repositoryId !== input.repository.repositoryId ||
    !grant.remoteUrl ||
    /[\r\n]/.test(grant.remoteUrl)
  )
    return yield* new ExecutionPublishError({ reason: refused });
  // The forge uses the stored URL. Git may apply URL rewrites and multiple push URLs.
  const validateOrigin = Effect.gen(function* () {
    for (const args of [
      ["config", "--get-all", "remote.origin.url"],
      ["remote", "get-url", "--all", "origin"],
      ["remote", "get-url", "--push", "--all", "origin"],
    ]) {
      if ((yield* git(args, refused)) !== grant.remoteUrl)
        return yield* new ExecutionPublishError({ reason: refused });
    }
  });
  yield* validateOrigin;

  const current = yield* git(
    ["symbolic-ref", "--quiet", "--short", "HEAD"],
    "worktree is not on the admitted branch",
  );
  if (current !== input.branch)
    return yield* new ExecutionPublishError({ reason: "worktree is not on the admitted branch" });

  // 1. Commit what the run left uncommitted, never secret-looking files.
  const changed = statusPaths(
    yield* git(
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      "could not read worktree status",
    ),
  );
  const leftSecrets = changed.filter(isSecretPath);
  if (changed.some((path) => !isSecretPath(path))) {
    yield* git(["add", "-A", "--", ".", ...SECRET_PATHSPECS], "could not stage changes");
    // A secret the agent staged itself is unstaged, not committed.
    const stagedSecrets = splitNul(
      yield* git(["diff", "--cached", "--name-only", "-z"], "could not read staged changes"),
    ).filter(isSecretPath);
    if (stagedSecrets.length > 0)
      yield* git(["reset", "-q", "--", ...stagedSecrets], "could not unstage secret files");
    const staged = yield* git(
      ["diff", "--cached", "--name-only", "-z"],
      "could not read staged changes",
    );
    if (staged.length > 0)
      yield* git(
        [
          ...(yield* identityFallback((args) => git(args, "could not read git identity"))),
          "commit",
          "--no-verify",
          "-q",
          "-m",
          issue ? `${input.title}\n\nRefs: ${issue}` : input.title,
        ],
        "could not commit worktree changes",
      );
  }
  if (leftSecrets.length > 0)
    yield* Effect.logWarning("Bob publish left secret-looking files uncommitted.", {
      count: leftSecrets.length,
    });

  // 2. Nothing beyond the admitted base means nothing to publish.
  const base = yield* git(
    ["rev-parse", "--verify", "--quiet", `${input.baseRevision}^{commit}`],
    "base revision not found",
  );
  const head = yield* git(["rev-parse", "--verify", "HEAD^{commit}"], "could not resolve HEAD");
  const ahead = yield* git(
    ["rev-list", "--count", `${base}..${head}`],
    "could not compare with base",
  );
  if (ahead === "0") return { publishSkippedReason: "no changes" } satisfies PublishResult;
  const touched = splitNul(
    yield* git(["diff", "--name-only", "-z", base, head], "could not compare with base"),
  );
  if (touched.length === 0) return { publishSkippedReason: "no changes" } satisfies PublishResult;
  if (touched.some(isSecretPath))
    return yield* new ExecutionPublishError({
      reason: "branch contains secret-looking files; not published",
    });

  // 3. Push. The branch belongs to this attempt, so lease against what origin has now.
  yield* validateOrigin;
  const ref = `refs/heads/${input.branch}`;
  const remote = (yield* git(["ls-remote", "origin", ref], "push failed")).split(/\s/)[0] ?? "";
  if (remote !== head)
    yield* git(
      [
        "push",
        "--no-verify",
        "--quiet",
        `--force-with-lease=${ref}:${remote}`,
        "origin",
        `${head}:${ref}`,
      ],
      "push failed",
    );

  // Receipt consumers need a reviewable PR before trusting publishedHead.
  yield* validateOrigin;
  const source = { cwd: input.cwd, branch: input.branch };
  let pullRequest = yield* port.findOpenPullRequest(source);
  if (!pullRequest) {
    const baseBranch = yield* port.defaultBranch(input.cwd);
    if (!baseBranch) return yield* new ExecutionPublishError({ reason: "default branch unknown" });
    const body = [
      input.acceptanceCriteria.length > 0
        ? `Acceptance criteria:\n${input.acceptanceCriteria.map((criterion) => `- ${criterion}`).join("\n")}`
        : null,
      `Bob work item: ${input.itemId}`,
      issue ? `Refs: ${issue}` : null,
    ]
      .filter((part) => part !== null)
      .join("\n\n");
    yield* port.createPullRequest({
      cwd: input.cwd,
      branch: input.branch,
      baseBranch,
      title: asWorkInProgress(input.title),
      body,
    });
    pullRequest = yield* port.findOpenPullRequest(source);
    if (!pullRequest)
      return yield* new ExecutionPublishError({ reason: "pull request lookup failed" });
  }
  return {
    publishedHead: {
      branch: input.branch,
      commitSha: head,
      pullRequest: {
        repository: input.repository,
        number: pullRequest.number,
        ...(pullRequest.url ? { url: pullRequest.url } : {}),
      },
    },
  } satisfies PublishResult;
});

/** Publishes a succeeded run. Never fails: a failure becomes `publishSkippedReason`. */
export const publish = (input: PublishInput) =>
  publishExecution(input).pipe(
    Effect.timeout("3 minutes"),
    Effect.map((result): PublishResult => result),
    Effect.catch((error) =>
      Effect.succeed<PublishResult>({
        publishSkippedReason:
          error._tag === "ExecutionPublishError" ? error.reason : "publish timed out",
      }),
    ),
    Effect.catchDefect(() =>
      Effect.succeed<PublishResult>({ publishSkippedReason: "publish failed" }),
    ),
  );

/** The live `git` port operation. */
export const runGit =
  (process: ProcessRunner.ProcessRunner["Service"]): ExecutionPublishPort["Service"]["git"] =>
  (cwd, args, reason) =>
    process
      .run({
        command: "git",
        args: ["--no-optional-locks", ...args],
        cwd,
        timeout: args[0] === "push" || args[0] === "ls-remote" ? "90 seconds" : "30 seconds",
        maxOutputBytes: 1024 * 1024,
        // Never block on a credential prompt.
        env: {
          GCM_INTERACTIVE: "never",
          GIT_ASKPASS: "",
          GIT_TERMINAL_PROMPT: "0",
          SSH_ASKPASS: "",
          SSH_ASKPASS_REQUIRE: "never",
        },
      })
      .pipe(
        Effect.mapError((cause) => new ExecutionPublishError({ reason, cause })),
        Effect.flatMap((result) =>
          result.code === 0 && !result.stdoutTruncated
            ? Effect.succeed(result.stdout.trim())
            : Effect.fail(new ExecutionPublishError({ reason })),
        ),
      );

const make = Effect.gen(function* () {
  const process = yield* ProcessRunner.ProcessRunner;
  const registry = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const fs = yield* FileSystem.FileSystem;
  const git = runGit(process);
  // The same forge provider (and its fj/tea/gh credentials) the git panel uses for `origin`.
  const provider = Effect.fn("ExecutionPublishPort.provider")(function* (cwd: string) {
    const remoteUrl = yield* git(
      cwd,
      ["config", "--get", "remote.origin.url"],
      "pull request host unknown",
    );
    const info = sourceControlDefinitions.recognizeRemote(remoteUrl);
    if (!info) return yield* new ExecutionPublishError({ reason: "pull request host unknown" });
    const handle = yield* registry
      .resolveHandle({ cwd, context: { provider: info, remoteName: "origin", remoteUrl } })
      .pipe(
        Effect.mapError(
          (cause) => new ExecutionPublishError({ reason: "pull request host unknown", cause }),
        ),
      );
    return handle.provider;
  });
  const findOpenPullRequest = Effect.fn("ExecutionPublishPort.findOpenPullRequest")(
    function* (input: { readonly cwd: string; readonly branch: string }) {
      const forge = yield* provider(input.cwd);
      const requests = yield* forge.listChangeRequests({
        cwd: input.cwd,
        headSelector: input.branch,
        state: "open",
        limit: 10,
      });
      const match = requests.find((request) => request.headRefName === input.branch);
      return match ? { number: match.number, url: match.url } : null;
    },
    Effect.mapError(
      (cause) => new ExecutionPublishError({ reason: "pull request lookup failed", cause }),
    ),
  );
  const defaultBranch = Effect.fn("ExecutionPublishPort.defaultBranch")(
    function* (cwd: string) {
      const forge = yield* provider(cwd);
      return yield* forge.getDefaultBranch({ cwd });
    },
    Effect.mapError(
      (cause) => new ExecutionPublishError({ reason: "default branch unknown", cause }),
    ),
  );
  const createPullRequest = Effect.fn("ExecutionPublishPort.createPullRequest")(
    function* (input: {
      readonly cwd: string;
      readonly branch: string;
      readonly baseBranch: string;
      readonly title: string;
      readonly body: string;
    }) {
      const forge = yield* provider(input.cwd);
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bob-pr-" });
      const bodyFile = `${directory}/body.md`;
      yield* fs.writeFileString(bodyFile, input.body);
      yield* forge.createChangeRequest({
        cwd: input.cwd,
        baseRefName: input.baseBranch,
        headSelector: input.branch,
        title: input.title,
        bodyFile,
        // For forges with real drafts, where the title alone marks nothing.
        draft: true,
      });
    },
    Effect.scoped,
    Effect.mapError(
      (cause) => new ExecutionPublishError({ reason: "pull request creation failed", cause }),
    ),
  );
  return ExecutionPublishPort.of({ git, findOpenPullRequest, defaultBranch, createPullRequest });
});

export const layer = Layer.effect(ExecutionPublishPort, make);
