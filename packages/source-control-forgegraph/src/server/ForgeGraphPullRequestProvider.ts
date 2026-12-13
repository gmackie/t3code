import {
  SourceControlProviderKind,
  type PullRequestCapabilities,
  type PullRequestMergeMethod,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import {
  PullRequestProviderError,
  type ProviderRepositoryRef,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";

import { definition } from "../shared/definition.ts";
import * as ForgeGraphApi from "./ForgeGraphApi.ts";
import { forgeGraphRepositoryPath } from "../shared/forgeGraphHosts.ts";
import * as Json from "./forgeGraphJson.ts";
import * as ForgeGraphLookups from "./forgeGraphLookups.ts";

const KIND = SourceControlProviderKind.make("forgegraph");

/**
 * What ForgeGraph can do at most. A server without review threads reports no thread to reply to
 * or resolve, and one without native merge-when-green offers it only on the Forgejo backend, both
 * through each pull request's own permissions. Diffs and commits are FORGE-147's; a server
 * without those routes answers 404, and the Code tab says so.
 */
const CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: [...definition.changeRequestActions],
  mergeMethods: ["merge", "squash", "rebase"],
  search: false,
  reactions: false,
  labels: false,
  review: {
    inlineComment: true,
    reply: true,
    resolve: true,
    verdicts: ["approve", "request-changes", "comment"],
  },
  reviewers: { request: false, listCandidates: false },
  edit: { changeRequest: true, comment: false },
};

const UNAVAILABLE_REQUIREMENT = {
  missing:
    "No ForgeGraph credential on the server. Sign in from Settings → Source Control, set FG_API_TOKEN, or run `forge login` on the server.",
  unauthenticated:
    "ForgeGraph refused the server's token. Sign in again from Settings → Source Control.",
};

const HEAD_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const COMMENT_ID = /^[A-Za-z0-9_-]{1,128}$/u;
/** How long a server that answered 404 for mergeability is not asked again. */
const MERGEABILITY_RETRY_MS = 5 * 60_000;
/** How long one mergeability read answers, so a watch's fingerprint and detail share it. */
const MERGEABILITY_TTL = Duration.seconds(10);
/** A diff ForgeGraph is still computing is asked for again this many times before giving up. */
const DIFF_PENDING_ATTEMPTS = 10;
/** The longest wait between those asks, whatever `retryAfter` says. */
const DIFF_PENDING_MAX_WAIT_SECONDS = 5;
/** One page of the whole diff; ForgeGraph's default, well under its 4 MiB ceiling. */
const DIFF_PAGE_BYTES = 512 * 1024;

type PullRef = ProviderRepositoryRef & { readonly number: number };

/** The sentence a refusal is shown with, for the codes ForgeGraph's merge and review routes use. */
function refusal(error: ForgeGraphApi.ForgeGraphApiError): string {
  switch (error.code) {
    case "stale_head":
      return "The pull request moved since it was read. Refresh it and try again.";
    case "merge_in_flight":
      return "ForgeGraph is already merging this pull request.";
    case "unsupported_strategy":
      return "This repository's ForgeGraph backend does not merge with that strategy.";
    case "running":
      return "ForgeGraph is already running this merge, so it can no longer be cancelled.";
    default:
      return error.status === 409 && error.operation === "submitReview"
        ? "The pull request moved since it was read. Refresh it and review the new head."
        : error.detail;
  }
}

/** @public */
export const makeWith = Effect.fn("ForgeGraphPullRequestProvider.makeWith")(function* (
  lookups: ForgeGraphLookups.ForgeGraphLookups,
) {
  const { api } = lookups;

  const failure = (operation: string, detail: string) =>
    new PullRequestProviderError({ provider: KIND, operation, reason: "failed", detail });

  const fromApi = (error: ForgeGraphApi.ForgeGraphApiError) =>
    new PullRequestProviderError({
      provider: KIND,
      operation: error.operation,
      reason: error.reason,
      detail: refusal(error),
      cause: error,
    });

  /** The repository a reference names, refused before anything is sent if it is not owner/repo. */
  const repositoryOf = (
    operation: string,
    input: ProviderRepositoryRef,
  ): Effect.Effect<string, PullRequestProviderError> =>
    forgeGraphRepositoryPath(input.repository) === input.repository
      ? Effect.succeed(input.repository)
      : Effect.fail(failure(operation, "ForgeGraph repositories are named owner/repo."));

  /**
   * A read may share one made a few seconds earlier; `fresh` reads again, for a write pinned to
   * what it read and for a permission check, which must answer as of now.
   */
  const readPull = (operation: string, input: PullRef, options?: { readonly fresh?: boolean }) =>
    repositoryOf(operation, input).pipe(
      Effect.flatMap((repository) =>
        lookups.pull(operation, repository, input.number, options).pipe(Effect.mapError(fromApi)),
      ),
    );
  const readPullFresh = (operation: string, input: PullRef) =>
    readPull(operation, input, { fresh: true });

  /** What a write changed is read anew next time, not answered from before it. */
  const afterWrite =
    (input: PullRef) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.ensuring(
          Effect.all(
            [
              lookups.forgetPull(input.repository, input.number),
              Cache.invalidateAll(mergeabilities),
            ],
            { discard: true },
          ),
        ),
      );

  const post = (operation: string, path: string, body: unknown) =>
    api
      .request({ operation, method: "POST", path, body })
      .pipe(Effect.asVoid, Effect.mapError(fromApi));

  /** FORGE-502's edit route; a server without it answers 404 or 405. */
  const edit = (
    operation: string,
    input: PullRef,
    body: { readonly title?: string; readonly body?: string; readonly draft?: boolean },
  ) =>
    readPullFresh(operation, input).pipe(
      Effect.flatMap((pull) =>
        api
          .request({
            operation,
            method: "PATCH",
            path: `/fg/prs/${encodeURIComponent(pull.id)}`,
            body,
          })
          .pipe(
            Effect.asVoid,
            Effect.mapError((error) =>
              error.status === 404 || error.status === 405
                ? failure(operation, "This ForgeGraph server does not edit pull requests yet.")
                : fromApi(error),
            ),
          ),
      ),
    );

  /** A FORGE-147 route's 404 is a server without it; its 501 is a pull request without a diff. */
  const fromDiffApi = (error: ForgeGraphApi.ForgeGraphApiError) =>
    error.status === 404
      ? failure(error.operation, "This ForgeGraph server does not serve pull request diffs yet.")
      : error.status === 501
        ? failure(error.operation, "ForgeGraph has no diff for this pull request.")
        : fromApi(error);

  /**
   * FORGE-171's one-commit route names a commit outside the pull request in its 404; any other
   * 404 is a server without the route.
   */
  const fromCommitDiffApi = (error: ForgeGraphApi.ForgeGraphApiError) =>
    error.status !== 404
      ? fromDiffApi(error)
      : error.detail === "Commit not in this PR"
        ? failure(
            error.operation,
            "ForgeGraph does not list this commit in the pull request. It shows the newest 250.",
          )
        : failure(
            error.operation,
            "This ForgeGraph server does not show one commit's changes yet.",
          );

  /**
   * A diff route's ready answer. A head ForgeGraph is still computing (a git job takes 30–90 s)
   * is asked for again at its `retryAfter`, a bounded number of times.
   */
  const readDiffRoute = <S extends typeof Json.ForgeGraphDiffPage | typeof Json.ForgeGraphCommits>(
    operation: string,
    path: string,
    schema: S,
    fromError: (error: ForgeGraphApi.ForgeGraphApiError) => PullRequestProviderError = fromDiffApi,
  ) => {
    const attempt = (
      remaining: number,
    ): Effect.Effect<Extract<S["Type"], { readonly status: "ready" }>, PullRequestProviderError> =>
      lookups.read({ operation, method: "GET", path }, schema).pipe(
        Effect.mapError(fromError),
        Effect.flatMap((answer) => {
          const value = answer as S["Type"];
          if (value.status === "ready")
            return Effect.succeed(value as Extract<S["Type"], { readonly status: "ready" }>);
          if (remaining <= 1)
            return Effect.fail(
              failure(operation, "ForgeGraph is still computing this diff. Try again shortly."),
            );
          const wait = Math.min(Math.max(value.retryAfter ?? 3, 1), DIFF_PENDING_MAX_WAIT_SECONDS);
          return Effect.sleep(Duration.seconds(wait)).pipe(Effect.andThen(attempt(remaining - 1)));
        }),
      );
    return attempt(DIFF_PENDING_ATTEMPTS);
  };

  const checksFor = (operation: string, input: PullRef, pull: Json.NumberedPull) =>
    lookups.pullChecks(operation, input.repository, pull).pipe(
      Effect.mapError(fromApi),
      Effect.flatMap((gate) =>
        api.server.pipe(Effect.map((server) => Json.toCheckReport(gate, pull, server))),
      ),
    );

  /**
   * The size ForgeGraph has ready for the head. Reading a pull request never waits on a diff job,
   * so a head still computing, a server without the route, or any failure leaves it unknown.
   */
  const fileTotalsOf = (pull: Json.NumberedPull) =>
    lookups
      .read(
        {
          operation: "getChangeRequest",
          method: "GET",
          path: `/fg/prs/${encodeURIComponent(pull.id)}/files`,
        },
        Json.ForgeGraphFileTotals,
      )
      .pipe(
        Effect.map((answer) => (answer.status === "ready" ? answer.totals : null)),
        Effect.orElseSucceed(() => null),
      );

  const merge = Effect.fn("ForgeGraphPullRequestProvider.merge")(function* (
    input: PullRef & { readonly mergeMethod?: PullRequestMergeMethod; readonly whenGreen: boolean },
  ) {
    const operation = input.whenGreen ? "enable-auto-merge" : "merge";
    const pull = yield* readPullFresh(operation, input);
    if (pull.status === "merged") return;
    // An older server ignores `whenGreen` on a native pull request and merges at once.
    if (input.whenGreen && !Json.canMergeWhenGreen(pull))
      return yield* failure(
        operation,
        "This ForgeGraph server cannot merge native pull requests when green yet.",
      );
    if ((input.mergeMethod ?? "merge") === "rebase" && pull.prBackend === "native")
      return yield* failure(operation, "Native ForgeGraph pull requests do not rebase-merge.");
    // Pinned to the head that was read, so a push in between is refused rather than merged unseen.
    yield* post(operation, `/fg/prs/${encodeURIComponent(pull.id)}/merge`, {
      strategy: input.mergeMethod ?? "merge",
      whenGreen: input.whenGreen,
      ...(pull.headSha && HEAD_SHA.test(pull.headSha) ? { expectedHeadSha: pull.headSha } : {}),
    });
  });

  // A server without the route answers 404 for every pull request, so it is not asked for a while.
  let mergeabilityMissingAt: number | null = null;
  const readMergeabilityUncached = Effect.fn("ForgeGraphPullRequestProvider.readMergeability")(
    function* (id: string) {
      const now = yield* Clock.currentTimeMillis;
      if (mergeabilityMissingAt !== null && now - mergeabilityMissingAt < MERGEABILITY_RETRY_MS)
        return null;
      return yield* lookups
        .read(
          {
            operation: "getChangeRequest",
            path: `/fg/prs/${encodeURIComponent(id)}/mergeability`,
          },
          Json.ForgeGraphMergeability,
        )
        .pipe(
          Effect.tap(() => Effect.sync(() => (mergeabilityMissingAt = null))),
          Effect.catchTags({
            ForgeGraphApiError: (error) => {
              if (error.reason === "unauthenticated" || error.reason === "rate-limited")
                return Effect.fail(fromApi(error));
              if (error.status === 404) mergeabilityMissingAt = now;
              // Mergeability decorates the detail; without it the detail still stands.
              return Effect.succeed(null);
            },
          }),
        );
    },
  );
  const mergeabilities = yield* Cache.makeWith(readMergeabilityUncached, {
    capacity: 256,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? MERGEABILITY_TTL : Duration.zero),
  });
  const readMergeability = (pull: Json.NumberedPull) => Cache.get(mergeabilities, pull.id);

  const cancelAutoMerge = Effect.fn("ForgeGraphPullRequestProvider.cancelAutoMerge")(function* (
    input: PullRef,
  ) {
    const operation = "disable-auto-merge";
    const pull = yield* readPullFresh(operation, input);
    yield* lookups
      .read(
        {
          operation,
          method: "DELETE",
          path: `/fg/prs/${encodeURIComponent(pull.id)}/merge`,
        },
        Json.ForgeGraphMergeCancelled,
      )
      .pipe(
        // The pull request was just read, so a 404 is a server without the route.
        Effect.mapError((error) =>
          error.status === 404
            ? failure(operation, "This ForgeGraph server cannot cancel a merge when green yet.")
            : fromApi(error),
        ),
      );
    // `cancelled: false` means nothing was pending, which is the state asked for.
  });

  /** A thread root's or reply's id as ForgeGraph writes it, refused before it reaches a path. */
  const commentId = (operation: string, id: string) =>
    COMMENT_ID.test(id)
      ? Effect.succeed(id)
      : Effect.fail(failure(operation, "ForgeGraph comment ids are opaque slugs."));

  /** Refuses thread writes on a server without threads, which would post a loose comment instead. */
  const readThreadedPull = (operation: string, input: PullRef) =>
    readPullFresh(operation, input).pipe(
      Effect.filterOrFail(Json.hasThreads, () =>
        failure(operation, "This ForgeGraph server does not support review threads yet."),
      ),
    );

  const provider: PullRequestProviderApi = {
    kind: KIND,
    capabilities: CAPABILITIES,
    unavailableRequirement: UNAVAILABLE_REQUIREMENT,
    getViewer: () =>
      lookups.read({ operation: "getViewer", path: "/fg/whoami" }, Json.ForgeGraphWhoami).pipe(
        Effect.mapError(fromApi),
        Effect.flatMap((whoami) =>
          whoami.user
            ? Effect.succeed(whoami.user)
            : Effect.fail(failure("getViewer", "ForgeGraph's token belongs to no named user.")),
        ),
      ),
    listChangeRequests: Effect.fn("ForgeGraphPullRequestProvider.listChangeRequests")(
      function* (input) {
        const operation = "listChangeRequests";
        const repository = yield* repositoryOf(operation, input);
        const page = yield* lookups
          .listPulls(operation, repository, input.state, Math.max(1, input.limit))
          .pipe(Effect.mapError(fromApi));
        const viewer = input.viewer.toLowerCase();
        const server = yield* api.server;
        return {
          items: page.pulls
            // ForgeGraph names authors by display name, so this narrows as far as it can.
            .filter(
              (pull) => input.involvement !== "authored" || pull.author?.toLowerCase() === viewer,
            )
            .map((pull) => Json.toChangeRequest(pull, server)),
          truncated: page.truncated,
          continues: false,
        };
      },
    ),
    getChangeRequestSummary: Effect.fn("ForgeGraphPullRequestProvider.getChangeRequestSummary")(
      function* (input) {
        const pull = yield* readPull("getChangeRequestSummary", input);
        const server = yield* api.server;
        if (pull.prBackend === "native" || Json.stateOf(pull) !== "open") {
          return Json.toChangeRequest(pull, server);
        }
        const { checksState } = yield* checksFor("getChangeRequestSummary", input, pull);
        return Json.toChangeRequest(pull, server, checksState);
      },
    ),
    getChangeRequestChecks: Effect.fn("ForgeGraphPullRequestProvider.getChangeRequestChecks")(
      function* (input) {
        const pull = yield* readPull("getChangeRequestChecks", input);
        const { checks } = yield* checksFor("getChangeRequestChecks", input, pull);
        return { state: Json.stateOf(pull), checks };
      },
    ),
    getChangeRequest: Effect.fn("ForgeGraphPullRequestProvider.getChangeRequest")(
      function* (input) {
        const pull = yield* readPull("getChangeRequest", input);
        const [{ checks, checksState }, mergeability, totals] = yield* Effect.all(
          [checksFor("getChangeRequest", input, pull), readMergeability(pull), fileTotalsOf(pull)],
          { concurrency: 3 },
        );
        const server = yield* api.server;
        const autoMerge =
          mergeability?.autoMerge !== undefined ? mergeability.autoMerge : pull.autoMerge;
        const state = Json.stateOf(pull);
        return {
          ...Json.toChangeRequest(pull, server, checksState),
          headSha: pull.headSha ?? null,
          body: pull.body ?? "",
          changedFiles: totals?.files ?? 0,
          ...(totals === null ? {} : { additions: totals.additions, deletions: totals.deletions }),
          mergedAt: state === "merged" ? Json.lastActivityAt(pull) : null,
          closedAt: state === "open" ? null : Json.lastActivityAt(pull),
          reviewers: [...new Set((pull.reviews ?? []).map((review) => review.author))]
            .filter((author) => author !== "unknown")
            .map((login) => ({ login, name: null, avatarUrl: null })),
          checks,
          ...(mergeability === null ? {} : { mergeability: Json.mergeableOf(pull, mergeability) }),
          // Absent where the server cannot say whether a merge-when-green request is pending.
          ...(autoMerge === undefined
            ? {}
            : {
                autoMergeEnabled: autoMerge !== null,
                ...(autoMerge?.strategy === "merge" ||
                autoMerge?.strategy === "squash" ||
                autoMerge?.strategy === "rebase"
                  ? { autoMergeMethod: autoMerge.strategy }
                  : {}),
              }),
          mergeCapabilities: Json.toMergeCapabilities(pull, mergeability),
          viewerPermissions: Json.toViewerPermissions(
            autoMerge === undefined ? pull : { ...pull, autoMerge },
          ),
        };
      },
    ),
    getChangeRequestActivity: Effect.fn("ForgeGraphPullRequestProvider.getChangeRequestActivity")(
      function* (input) {
        const pull = yield* readPull("getChangeRequestActivity", input);
        // Commits ride along when ForgeGraph has them ready; the conversation never waits on a
        // diff job, and a server without the route lists none.
        const commits = yield* lookups
          .read(
            {
              operation: "getChangeRequestActivity",
              method: "GET",
              path: `/fg/prs/${encodeURIComponent(pull.id)}/commits?limit=250`,
            },
            Json.ForgeGraphCommits,
          )
          .pipe(
            Effect.map((answer) =>
              answer.status === "ready" ? Json.toCommits(answer.commits) : [],
            ),
            Effect.orElseSucceed(() => []),
          );
        return { ...Json.toActivity(pull), commits };
      },
    ),
    getViewerPermissions: (input) =>
      readPullFresh("getViewerPermissions", input).pipe(Effect.map(Json.toViewerPermissions)),
    /**
     * The pull request's state, head, CI, mergeability and remarks, so a watch reads the rest only
     * when one of them moved: one read of the pull request and one of its mergeability, which the
     * detail read after it shares, in place of the five a full read takes.
     */
    getChangeRequestWatchFingerprint: Effect.fn(
      "ForgeGraphPullRequestProvider.getChangeRequestWatchFingerprint",
    )(function* (input) {
      const pull = yield* readPull("getChangeRequestWatchFingerprint", input);
      const mergeability = Json.stateOf(pull) === "open" ? yield* readMergeability(pull) : null;
      return Json.toWatchFingerprint(pull, mergeability);
    }),
    getDiff: Effect.fn("ForgeGraphPullRequestProvider.getDiff")(function* (input) {
      // FORGE-171 takes a commit by its full id, as the pull request's commit list gives it.
      const commit = input.commit?.toLowerCase();
      if (commit !== undefined && !HEAD_SHA.test(commit))
        return yield* failure("getDiff", "ForgeGraph needs the commit's full id.");
      const pull = yield* readPull("getDiff", input);
      const query = new URLSearchParams({ maxBytes: String(DIFF_PAGE_BYTES) });
      if (input.cursor) query.set("cursor", input.cursor);
      const id = encodeURIComponent(pull.id);
      const page = yield* commit === undefined
        ? readDiffRoute("getDiff", `/fg/prs/${id}/diff?${query}`, Json.ForgeGraphDiffPage)
        : readDiffRoute(
            "getDiff",
            `/fg/prs/${id}/commits/${commit}/diff?${query}`,
            Json.ForgeGraphDiffPage,
            fromCommitDiffApi,
          );
      return {
        patch: page.patch,
        truncated: page.truncated === true,
        nextCursor: page.nextCursor ?? null,
      };
    }),
    runAction: Effect.fn("ForgeGraphPullRequestProvider.runAction")(
      function* (input) {
        switch (input.action) {
          case "merge":
            return yield* merge({ ...input, whenGreen: false });
          case "enable-auto-merge":
            return yield* merge({ ...input, whenGreen: true });
          case "disable-auto-merge":
            return yield* cancelAutoMerge(input);
          case "ready":
          case "draft":
            return yield* edit("runAction", input, { draft: input.action === "draft" });
          case "close": {
            const pull = yield* readPullFresh("close", input);
            if (Json.stateOf(pull) !== "open") return;
            return yield* post("close", `/fg/prs/${encodeURIComponent(pull.id)}/close`, {});
          }
          default:
            return yield* failure(
              input.action,
              `ForgeGraph cannot ${input.action} from T3 Code yet.`,
            );
        }
      },
      (effect, input) => effect.pipe(afterWrite(input)),
    ),
    updateChangeRequest: Effect.fn("ForgeGraphPullRequestProvider.updateChangeRequest")(
      function* (input) {
        yield* edit("updateChangeRequest", input, {
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.body === undefined ? {} : { body: input.body }),
        });
      },
      (effect, input) => effect.pipe(afterWrite(input)),
    ),
    comment: Effect.fn("ForgeGraphPullRequestProvider.comment")(
      function* (input) {
        const pull = yield* readPullFresh("comment", input);
        yield* post("comment", `/fg/prs/${encodeURIComponent(pull.id)}/comments`, {
          body: input.body,
        });
      },
      (effect, input) => effect.pipe(afterWrite(input)),
    ),
    submitReview: Effect.fn("ForgeGraphPullRequestProvider.submitReview")(
      function* (input) {
        const pull = yield* readPullFresh("submitReview", input);
        if (!pull.headSha)
          return yield* failure(
            "submitReview",
            "ForgeGraph has not reported the pull request's head.",
          );
        // Pinned to the head that was read: ForgeGraph refuses the verdict if the branch moved.
        yield* post("submitReview", `/fg/prs/${encodeURIComponent(pull.id)}/review`, {
          expectedHeadSha: pull.headSha,
          idempotencyKey: yield* randomUuidV4,
          verdict: Json.REVIEW_VERDICT[input.verdict],
          ...(input.body.length === 0 ? {} : { body: input.body }),
        });
        // ForgeGraph has no pending review to hold them, so the line comments follow the verdict,
        // which is the head-pinned write: a moved head refuses the review before any is posted.
        for (const draft of input.comments) {
          yield* post(
            "submitReview",
            `/fg/prs/${encodeURIComponent(pull.id)}/comments`,
            Json.toInlineComment(draft),
          );
        }
      },
      (effect, input) => effect.pipe(afterWrite(input)),
    ),
    listReviewerCandidates: () =>
      Effect.fail(
        failure("listReviewerCandidates", "ForgeGraph reviewer requests are not supported."),
      ),
    setReviewerRequest: () =>
      Effect.fail(failure("setReviewerRequest", "ForgeGraph reviewer requests are not supported.")),
    // Threads are one level deep; a reply takes its root's anchor, so only the root is named.
    replyToThread: Effect.fn("ForgeGraphPullRequestProvider.replyToThread")(
      function* (input) {
        const parentId = yield* commentId("replyToThread", input.threadId);
        const pull = yield* readThreadedPull("replyToThread", input);
        yield* post("replyToThread", `/fg/prs/${encodeURIComponent(pull.id)}/comments`, {
          body: input.body,
          parentId,
        });
      },
      (effect, input) => effect.pipe(afterWrite(input)),
    ),
    setReaction: () =>
      Effect.fail(failure("setReaction", "ForgeGraph reactions are not supported.")),
    setThreadResolution: Effect.fn("ForgeGraphPullRequestProvider.setThreadResolution")(
      function* (input) {
        const id = yield* commentId("setThreadResolution", input.threadId);
        const pull = yield* readThreadedPull("setThreadResolution", input);
        yield* post(
          "setThreadResolution",
          `/fg/prs/${encodeURIComponent(pull.id)}/comments/${id}/resolve`,
          { resolved: input.resolved },
        );
      },
      (effect, input) => effect.pipe(afterWrite(input)),
    ),
  };
  return provider;
});

/** @public */
export const make = ForgeGraphLookups.make.pipe(Effect.flatMap(makeWith));
