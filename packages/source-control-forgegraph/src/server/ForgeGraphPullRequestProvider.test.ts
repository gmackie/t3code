import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as ForgeGraphApi from "./ForgeGraphApi.ts";
import * as ForgeGraphCredentials from "./ForgeGraphCredentials.ts";
import * as ForgeGraphPullRequestProvider from "./ForgeGraphPullRequestProvider.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

interface SentRequest {
  readonly method: string;
  /** The path below `/api`, without its query. */
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
}

type Route = unknown | ((request: SentRequest) => readonly [status: number, body: unknown]);

/**
 * forgegraf.com answering `"METHOD /path"` (query stripped) from `routes`; anything else is a
 * 404. A function route picks its own status. Every request is recorded in order.
 */
function fakeForgeGraph(routes: Record<string, Route>) {
  const sent: Array<SentRequest> = [];
  const client = HttpClient.make((request: HttpClientRequest.HttpClientRequest) => {
    const url = new URL(request.url);
    assert.strictEqual(url.origin, "https://forgegraf.com");
    assert.strictEqual(request.headers.authorization, "Bearer fg_env");
    const entry: SentRequest = {
      method: request.method,
      path: url.pathname.slice("/api".length),
      query: url.searchParams,
      body:
        request.body._tag === "Uint8Array"
          ? decodeJson(new TextDecoder().decode(request.body.body))
          : undefined,
    };
    sent.push(entry);
    const route = routes[`${entry.method} ${entry.path}`];
    const [status, body] =
      route === undefined
        ? [404, { error: "Not found" }]
        : typeof route === "function"
          ? route(entry)
          : [200, route];
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, new Response(encodeJson(body), { status })),
    );
  });
  const layer = ForgeGraphApi.layer.pipe(
    Layer.provide(ForgeGraphCredentials.layer),
    Layer.provide(TestSourceControlHost.layer()),
    // An environment token, so no test reads the forge CLI's file.
    Layer.provide(Layer.succeed(HostProcess.Environment, { FG_API_TOKEN: "fg_env" })),
    Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/nonexistent-home")),
    Layer.provide(FileSystem.layerNoop({})),
    Layer.provide(Path.layer),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
  );
  const writes = () => sent.filter((request) => request.method !== "GET");
  return { layer, sent, writes };
}

const head = "949ccb85b7233f853a4cf3cfdac9d410d52ff2b4";
const target = {
  cwd: "/repo",
  host: "git.forgegraf.com",
  repository: "gmackie/t3code",
  number: 33,
};

const repositoryRoutes = {
  "GET /fg/repositories/resolve": {
    repository: {
      id: "repo-1",
      slug: "gmackie-t3code",
      owner: "gmackie",
      repoName: "t3code",
      defaultBranch: "custom-local",
      // Extra fields an older server leaks are ignored, never echoed.
      webhookSecret: "do-not-read",
    },
  },
  "GET /fg/apps": {
    apps: [
      { slug: "other", repositoryId: "repo-2" },
      { slug: "t3code", repositoryId: "repo-1" },
    ],
  },
};

const detail = (overrides: Record<string, unknown> = {}) => ({
  id: "cs-33",
  title: "T3CODE-26: skip ledger tests",
  status: "open",
  author: "gmackie",
  createdAt: "2026-10-18T19:33:04.084Z",
  headSha: head,
  sourceBranch: "feature/T3CODE-26",
  targetBranch: "custom-local",
  number: 33,
  prBackend: "forgejo",
  merge: null,
  comments: [],
  reviews: [],
  ...overrides,
});

const byNumber = {
  "GET /fg/prs": (request: SentRequest) =>
    [
      200,
      {
        prs:
          request.query.get("number") === "33"
            ? [
                {
                  id: "cs-33",
                  title: "x",
                  status: "open",
                  createdAt: "2026-10-18T19:33:04.084Z",
                  number: 33,
                },
              ]
            : [],
      },
    ] as const,
};

const run = <A, E>(
  routes: Record<string, Route>,
  use: (provider: Effect.Success<typeof ForgeGraphPullRequestProvider.make>) => Effect.Effect<A, E>,
) => {
  const fake = fakeForgeGraph(routes);
  return ForgeGraphPullRequestProvider.make.pipe(
    Effect.flatMap(use),
    Effect.map((result) => ({ result, fake })),
    Effect.provide(fake.layer),
  );
};

describe("ForgeGraphPullRequestProvider", () => {
  it.effect("lists the newest numbered pull requests in the asked state", () =>
    Effect.gen(function* () {
      const { result, fake } = yield* run(
        {
          ...repositoryRoutes,
          "GET /fg/prs": {
            prs: [
              { id: "cs-old", title: "old", status: "open", createdAt: "2026-10-01T00:00:00Z" },
              {
                id: "cs-closed",
                title: "closed",
                status: "closed",
                createdAt: "2026-10-19T00:00:00Z",
              },
              {
                id: "cs-native",
                title: "native",
                status: "open",
                createdAt: "2026-10-18T00:00:00Z",
              },
              { id: "cs-33", title: "new", status: "approved", createdAt: "2026-10-17T00:00:00Z" },
            ],
          },
          "GET /fg/prs/cs-old": detail({
            id: "cs-old",
            number: 12,
            createdAt: "2026-10-01T00:00:00Z",
          }),
          // Native, before ForgeGraph assigns per-repository numbers: left out, never numbered here.
          "GET /fg/prs/cs-native": detail({ id: "cs-native", number: null, prBackend: "native" }),
          "GET /fg/prs/cs-33": detail(),
        },
        (provider) =>
          provider.listChangeRequests({
            ...target,
            state: "open",
            involvement: "all",
            viewer: "gmackie",
            limit: 10,
          }),
      );
      assert.deepStrictEqual(
        result.items.map((item) => [item.number, item.state, item.url]),
        [
          [33, "open", "https://forgegraf.com/changesets/cs-33"],
          [12, "open", "https://forgegraf.com/changesets/cs-old"],
        ],
      );
      // An older server ignores `repository` and answers the thin list, so it is asked by app.
      assert.deepStrictEqual(
        fake.sent
          .filter((r) => r.path === "/fg/prs")
          .map((r) => [r.query.get("repository"), r.query.get("app")]),
        [
          ["gmackie/t3code", null],
          [null, "t3code"],
        ],
      );
      // The closed changeset was never read in full.
      assert.isFalse(fake.sent.some((r) => r.path === "/fg/prs/cs-closed"));
    }),
  );

  it.effect("reads past changesets without a number to fill the page", () =>
    Effect.gen(function* () {
      const { result } = yield* run(
        {
          ...repositoryRoutes,
          "GET /fg/prs": {
            prs: [
              // Forgejo-backed changesets that never got a Forgejo PR, newer than the real one.
              { id: "cs-a", title: "a", status: "open", createdAt: "2026-10-18T00:00:00Z" },
              { id: "cs-b", title: "b", status: "open", createdAt: "2026-10-17T00:00:00Z" },
              { id: "cs-17", title: "c", status: "open", createdAt: "2026-10-04T00:00:00Z" },
            ],
          },
          "GET /fg/prs/cs-a": detail({ id: "cs-a", number: null }),
          "GET /fg/prs/cs-b": detail({ id: "cs-b", number: null }),
          "GET /fg/prs/cs-17": detail({ id: "cs-17", number: 17 }),
        },
        (provider) =>
          provider.listChangeRequests({
            ...target,
            state: "open",
            involvement: "all",
            viewer: "gmackie",
            limit: 1,
          }),
      );
      assert.deepStrictEqual(
        result.items.map((item) => item.number),
        [17],
      );
      assert.isFalse(result.truncated);
    }),
  );

  it.effect("reads ForgeGraph CI on the head as checks linked to their run pages", () =>
    Effect.gen(function* () {
      const { result, fake } = yield* run(
        {
          ...repositoryRoutes,
          ...byNumber,
          "GET /fg/prs/cs-33": detail(),
          "GET /fg/ci/gate": {
            status: "pending",
            builds: [
              { id: "b-1", pipelineName: "ci", status: "running" },
              { id: "b-2", pipelineName: "lint", status: "passed" },
            ],
          },
        },
        (provider) => provider.getChangeRequest(target),
      );
      assert.deepStrictEqual(
        result.checks.map((check) => [check.name, check.status, check.url]),
        [
          ["ci", "pending", "https://forgegraf.com/ci/b-1"],
          ["lint", "success", "https://forgegraf.com/ci/b-2"],
        ],
      );
      assert.strictEqual(result.checksState, "pending");
      assert.strictEqual(result.headSha, head);
      assert.deepStrictEqual(
        [...fake.sent.find((r) => r.path === "/fg/ci/gate")!.query],
        [
          ["app", "t3code"],
          ["sha", head],
        ],
      );
      assert.deepStrictEqual(result.viewerPermissions.actions, [
        "merge",
        "enable-auto-merge",
        "draft",
        "close",
      ]);
      assert.deepStrictEqual(result.mergeCapabilities, { merge: true, squash: true, rebase: true });
    }),
  );

  it.effect("shows the original Forgejo jobs after merge or closure, even without an app", () =>
    Effect.gen(function* () {
      const job = "https://git.forgegraf.com/gmackie/t3code/actions/runs/1773/jobs/1";
      for (const state of ["merged", "closed"] as const) {
        const merged = state === "merged";
        const { result, fake } = yield* run(
          {
            "GET /fg/prs/by-number": detail({ status: state, ci: merged ? "fail" : "pass" }),
            "GET /fg/prs/cs-33/checks/history": (request: SentRequest) => {
              assert.strictEqual(request.query.get("sha"), head);
              assert.strictEqual(request.query.get("state"), state);
              return [
                200,
                {
                  headSha: head,
                  status: merged ? "pass" : "fail",
                  builds: [
                    {
                      id: "forgejo:product",
                      pipelineName: "Product",
                      status: merged ? "passed" : "failed",
                      runUrl: job,
                    },
                  ],
                },
              ];
            },
          },
          (provider) =>
            Effect.gen(function* () {
              const summary = yield* provider.getChangeRequestSummary!(target);
              const detail = yield* provider.getChangeRequest(target);
              const checks = yield* provider.getChangeRequestChecks!(target);
              return { summary, detail, checks };
            }),
        );
        assert.strictEqual(result.summary.checksState, merged ? "passing" : "failing");
        assert.strictEqual(result.detail.checksState, result.summary.checksState);
        assert.strictEqual(result.checks.state, state);
        assert.deepStrictEqual(result.checks.checks, result.detail.checks);
        assert.deepStrictEqual(
          result.detail.checks.map((c) => [c.name, c.status, c.url]),
          [["Product", merged ? "success" : "failure", job]],
        );
        assert.isFalse(
          fake.sent.some((r) => r.path === "/fg/ci/gate" || r.path.endsWith("/checks")),
        );
      }
    }),
  );

  it.effect("seeds and refreshes a watch from all checks on the PR head, without an app", () =>
    Effect.gen(function* () {
      const job = "https://git.forgegraf.com/gmackie/t3code/actions/runs/25/jobs/11";
      const passed = { id: "b-1", pipelineName: "Scaffold", status: "passed", runUrl: job };
      const product = { id: "forgejo:product", pipelineName: "Product", runUrl: job };
      let status = "pending";
      let resultOfProduct = "running";
      const { result, fake } = yield* run(
        {
          "GET /fg/prs/by-number": detail({ ci: "pass" }),
          "GET /fg/prs/cs-33/checks": () => [
            200,
            {
              headSha: head,
              status,
              builds: [passed, { ...product, status: resultOfProduct }],
            },
          ],
        },
        (provider) =>
          Effect.gen(function* () {
            const start = yield* provider.getChangeRequestSummary!(target);
            const checks = yield* provider.getChangeRequestChecks!(target);
            yield* TestClock.adjust("2 minutes");
            status = "fail";
            resultOfProduct = "failed";
            const failed = yield* provider.getChangeRequest(target);
            yield* TestClock.adjust("2 minutes");
            status = "pass";
            resultOfProduct = "passed";
            const recovered = yield* provider.getChangeRequestSummary!(target);
            return { start, checks, failed, recovered };
          }),
      );
      assert.strictEqual(result.start.checksState, "pending");
      assert.deepStrictEqual(
        result.checks.checks.map((check) => [check.name, check.status, check.url]),
        [
          ["Scaffold", "success", "https://forgegraf.com/ci/b-1"],
          ["Product", "pending", job],
        ],
      );
      assert.strictEqual(result.failed.checksState, "failing");
      assert.strictEqual(result.failed.checks[1]?.status, "failure");
      assert.strictEqual(result.recovered.checksState, "passing");
      assert.isFalse(fake.sent.some((r) => r.path === "/fg/apps" || r.path === "/fg/ci/gate"));
      const reads = fake.sent.filter((r) => r.path.endsWith("/checks"));
      assert.deepStrictEqual(
        reads.map((r) => r.query.get("sha")),
        [head, head, head],
      );
    }),
  );

  it.effect(
    "refuses a stale checks response or conflict without consulting the deployment gate",
    () =>
      Effect.gen(function* () {
        for (const [state, route, status] of [
          ["open", "checks", 200],
          ["open", "checks", 409],
          ["open", "checks", 503],
          ["merged", "checks/history", 200],
        ] as const) {
          const { fake } = yield* run(
            {
              ...repositoryRoutes,
              "GET /fg/prs/by-number": detail({ status: state, ci: "pass" }),
              [`GET /fg/prs/cs-33/${route}`]: () => [
                status,
                { headSha: "older", status: "pass", builds: [] },
              ],
              "GET /fg/ci/gate": { status: "pass", builds: [] },
            },
            (provider) => Effect.flip(provider.getChangeRequestSummary!(target)),
          );
          assert.isFalse(fake.sent.some((r) => r.path === "/fg/ci/gate"));
        }
      }),
  );

  it.effect("keeps history readable without showing a green gate for unverifiable jobs", () =>
    Effect.gen(function* () {
      for (const status of [404, 409, 503]) {
        const { result, fake } = yield* run(
          {
            ...repositoryRoutes,
            "GET /fg/prs/by-number": detail({ status: "merged", ci: "pass" }),
            "GET /fg/prs/cs-33/checks/history": () => [status, {}],
            "GET /fg/ci/gate": {
              status: "pass",
              builds: [{ id: "build", pipelineName: "Legacy", status: "passed" }],
            },
          },
          (provider) => provider.getChangeRequest(target),
        );
        const oldServer = status === 404;
        assert.strictEqual(result.state, "merged");
        assert.strictEqual(
          fake.sent.some((r) => r.path === "/fg/ci/gate"),
          oldServer,
        );
        assert.strictEqual(result.checksState, oldServer ? "passing" : undefined);
        assert.deepStrictEqual(
          result.checks.map((check) => check.name),
          oldServer ? ["Legacy"] : [],
        );
      }
    }),
  );

  it.effect(
    "revalidates a cached green head when the branch moves just before a watch starts",
    () =>
      Effect.gen(function* () {
        let moved = false;
        const { result } = yield* run(
          {
            "GET /fg/prs/by-number": detail({ ci: "pass" }),
            "GET /fg/prs/cs-33/checks": () =>
              moved
                ? [409, { error: "Head changed" }]
                : [
                    200,
                    {
                      headSha: head,
                      status: "pass",
                      builds: [{ id: "b", pipelineName: "Scaffold", status: "passed" }],
                    },
                  ],
          },
          (provider) =>
            Effect.gen(function* () {
              const previous = yield* provider.getChangeRequest(target);
              moved = true;
              yield* Effect.flip(provider.getChangeRequestSummary!(target));
              return previous;
            }),
        );
        assert.strictEqual(result.checksState, "passing");
      }),
  );

  it.effect(
    "does not let an optimistic rollup override incomplete, cancelled or unknown rows",
    () =>
      Effect.gen(function* () {
        for (const state of [null, "cancelled", "unrecognized", "queued"]) {
          const { result } = yield* run(
            {
              "GET /fg/prs/by-number": detail({ ci: "pass" }),
              "GET /fg/prs/cs-33/checks": {
                headSha: head,
                status: "pass",
                builds:
                  state === null
                    ? []
                    : [{ id: "forgejo:run", pipelineName: "Product", status: state }],
              },
            },
            (provider) => provider.getChangeRequest(target),
          );
          assert.strictEqual(result.checksState, state === "cancelled" ? "failing" : "pending");
          assert.strictEqual(
            result.checks[0]?.status,
            state === "cancelled" ? "cancelled" : "pending",
          );
          assert.strictEqual(result.checks[0]?.url, null);
        }
      }),
  );

  it.effect("does not promote missing or partial legacy Forgejo evidence to a passing watch", () =>
    Effect.gen(function* () {
      for (const builds of [[], [{ id: "known", pipelineName: "Scaffold", status: "passed" }]]) {
        const { result } = yield* run(
          {
            ...repositoryRoutes,
            "GET /fg/prs/by-number": detail({ ci: "pass" }),
            "GET /fg/ci/gate": { status: "pass", builds },
          },
          (provider) => provider.getChangeRequest(target),
        );
        assert.strictEqual(result.checksState, "pending");
        assert.isTrue(
          result.checks.some((check) => check.placeholder && check.status === "pending"),
        );
      }
    }),
  );

  it.effect("keeps an aggregate failure visible and rejects unrelated Forgejo log links", () =>
    Effect.gen(function* () {
      const { result } = yield* run(
        {
          "GET /fg/prs/by-number": detail({ ci: "pass" }),
          "GET /fg/prs/cs-33/checks": {
            headSha: head,
            status: "fail",
            builds: [
              {
                id: "forgejo:product",
                pipelineName: "Product",
                status: "queued",
                runUrl: "https://wrong.example/actions/runs/2",
              },
            ],
          },
        },
        (provider) => provider.getChangeRequest(target),
      );
      assert.strictEqual(result.checksState, "failing");
      assert.strictEqual(result.checks[0]?.url, null);
      assert.strictEqual(result.checks[0]?.status, "pending");
      assert.isTrue(result.checks.some((check) => check.status === "failure"));
    }),
  );

  it.effect("offers native pull requests neither merge-when-green nor rebase", () =>
    Effect.gen(function* () {
      const { result } = yield* run(
        { ...repositoryRoutes, ...byNumber, "GET /fg/prs/cs-33": detail({ prBackend: "native" }) },
        (provider) => provider.getViewerPermissions(target),
      );
      assert.deepStrictEqual(result.actions, ["merge", "draft", "close"]);
    }),
  );

  it.effect("edits a pull request and toggles its draft through FORGE-502's PATCH route", () =>
    Effect.gen(function* () {
      const routes = {
        ...repositoryRoutes,
        ...byNumber,
        "GET /fg/prs/cs-33": detail(),
        "PATCH /fg/prs/cs-33": detail(),
      };
      const { fake } = yield* run(routes, (provider) =>
        Effect.gen(function* () {
          yield* provider.updateChangeRequest!({ ...target, title: "T3CODE-26: new title" });
          yield* provider.updateChangeRequest!({ ...target, body: "New body" });
          yield* provider.runAction({ ...target, action: "draft" });
          yield* provider.runAction({ ...target, action: "ready" });
        }),
      );
      assert.deepStrictEqual(
        fake.writes().map((write) => [write.method, write.path, write.body]),
        [
          ["PATCH", "/fg/prs/cs-33", { title: "T3CODE-26: new title" }],
          ["PATCH", "/fg/prs/cs-33", { body: "New body" }],
          ["PATCH", "/fg/prs/cs-33", { draft: true }],
          ["PATCH", "/fg/prs/cs-33", { draft: false }],
        ],
      );

      const wip = yield* run(
        { ...routes, "GET /fg/prs/cs-33": detail({ title: "WIP: T3CODE-26: skip ledger tests" }) },
        (provider) => provider.getViewerPermissions(target),
      );
      assert.deepStrictEqual(wip.result.actions, ["merge", "enable-auto-merge", "ready", "close"]);
      assert.isTrue(wip.result.editChangeRequest);

      // A server from before FORGE-502 has no PATCH route.
      const older = yield* run(
        { ...repositoryRoutes, ...byNumber, "GET /fg/prs/cs-33": detail() },
        (provider) => Effect.flip(provider.runAction({ ...target, action: "ready" })),
      );
      assert.strictEqual(
        older.result.detail,
        "This ForgeGraph server does not edit pull requests yet.",
      );
    }),
  );

  it.effect("pins a review to the head it was read at", () =>
    Effect.gen(function* () {
      const { fake } = yield* run(
        {
          ...repositoryRoutes,
          ...byNumber,
          "GET /fg/prs/cs-33": detail(),
          "POST /fg/prs/cs-33/review": () => [201, { id: "r-1" }] as const,
        },
        (provider) =>
          provider.submitReview({ ...target, verdict: "approve", body: "", comments: [] }),
      );
      const [review] = fake.writes();
      const body = review?.body as Record<string, unknown>;
      assert.strictEqual(body.expectedHeadSha, head);
      assert.strictEqual(body.verdict, "approved");
      assert.isString(body.idempotencyKey);
      assert.notProperty(body, "body");
    }),
  );

  it.effect("says the head moved when ForgeGraph refuses a review as stale", () =>
    Effect.gen(function* () {
      const fake = fakeForgeGraph({
        ...repositoryRoutes,
        ...byNumber,
        "GET /fg/prs/cs-33": detail(),
        "POST /fg/prs/cs-33/review": () => [409, { error: "Head moved" }] as const,
      });
      const error = yield* ForgeGraphPullRequestProvider.make.pipe(
        Effect.flatMap((provider) =>
          provider.submitReview({
            ...target,
            verdict: "request-changes",
            body: "no",
            comments: [],
          }),
        ),
        Effect.flip,
        Effect.provide(fake.layer),
      );
      assert.strictEqual(error.reason, "failed");
      assert.match(error.detail, /moved since it was read/u);
    }),
  );

  it.effect("merges when green on the read head", () =>
    Effect.gen(function* () {
      const { fake } = yield* run(
        {
          ...repositoryRoutes,
          ...byNumber,
          "GET /fg/prs/cs-33": detail(),
          "POST /fg/prs/cs-33/merge": () => [200, { merged: false, scheduled: true }] as const,
        },
        (provider) =>
          provider.runAction({ ...target, action: "enable-auto-merge", mergeMethod: "squash" }),
      );
      assert.deepStrictEqual(
        fake.writes().map((write) => write.body),
        [{ strategy: "squash", whenGreen: true, expectedHeadSha: head }],
      );
    }),
  );

  it.effect("refuses merge-when-green on a native pull request before sending anything", () =>
    Effect.gen(function* () {
      const fake = fakeForgeGraph({
        ...repositoryRoutes,
        ...byNumber,
        "GET /fg/prs/cs-33": detail({ prBackend: "native" }),
      });
      const error = yield* ForgeGraphPullRequestProvider.make.pipe(
        Effect.flatMap((provider) =>
          provider.runAction({ ...target, action: "enable-auto-merge" }),
        ),
        Effect.flip,
        Effect.provide(fake.layer),
      );
      assert.match(error.detail, /native/u);
      assert.deepStrictEqual(fake.writes(), []);
    }),
  );

  it.effect("reports a number ForgeGraph does not know as not found", () =>
    Effect.gen(function* () {
      const fake = fakeForgeGraph({ ...repositoryRoutes, ...byNumber });
      const error = yield* ForgeGraphPullRequestProvider.make.pipe(
        Effect.flatMap((provider) => provider.getChangeRequest({ ...target, number: 404 })),
        Effect.flip,
        Effect.provide(fake.layer),
      );
      assert.strictEqual(error.reason, "not-found");
    }),
  );
});

describe("ForgeGraphPullRequestProvider against a FORGE-138 server", () => {
  const summary = (number: number, overrides: Record<string, unknown> = {}) => ({
    ...detail({ id: `cs-${number}`, number }),
    state: "open",
    isDraft: false,
    url: `https://forgegraf.com/changesets/cs-${number}`,
    ci: null,
    review: null,
    updatedAt: "2026-10-18T20:00:00.000Z",
    comments: undefined,
    reviews: undefined,
    ...overrides,
  });
  // The repository resolves with no app at all: nothing should need one.
  const resolveOnly = {
    "GET /fg/repositories/resolve": {
      repository: {
        id: "repo-1",
        slug: "gmackie-t3code",
        owner: "gmackie",
        repoName: "t3code",
        prBackend: "native",
        storageBackend: "artifacts",
        cloneUrl: "https://gitgw.forgegraf.com/gmackie/t3code.git",
      },
    },
    "GET /fg/apps": { apps: [] },
  };

  it.effect("lists by repository in pages, without reading each pull request", () =>
    Effect.gen(function* () {
      const { result, fake } = yield* run(
        {
          ...resolveOnly,
          "GET /fg/prs": (request: SentRequest) =>
            request.query.get("cursor") === null
              ? ([
                  200,
                  { prs: [summary(140, { ci: "running" }), summary(139)], nextCursor: "c-2" },
                ] as const)
              : ([200, { prs: [summary(12, { ci: "pass" })], nextCursor: "c-3" }] as const),
        },
        (provider) =>
          provider.listChangeRequests({
            ...target,
            state: "open",
            involvement: "all",
            viewer: "gmackie",
            limit: 3,
          }),
      );
      assert.deepStrictEqual(
        result.items.map((item) => [item.number, item.checksState ?? null]),
        [
          [140, "pending"],
          [139, null],
          [12, "passing"],
        ],
      );
      assert.isTrue(result.truncated);
      assert.deepStrictEqual(
        fake.sent.map((r) => [r.path, r.query.get("limit"), r.query.get("cursor")]),
        [
          ["/fg/prs", "3", null],
          ["/fg/prs", "1", "c-2"],
        ],
      );
    }),
  );

  it.effect("reads a native pull request by its number, with no app for CI", () =>
    Effect.gen(function* () {
      const { result, fake } = yield* run(
        {
          ...resolveOnly,
          "GET /fg/prs/by-number": (request: SentRequest) =>
            request.query.get("number") === "140" &&
            request.query.get("repository") === "gmackie/t3code"
              ? ([
                  200,
                  {
                    ...summary(140, { ci: "fail" }),
                    prBackend: "native",
                    body: "Native body",
                    mergeStrategies: ["merge", "squash", "fast-forward"],
                    comments: [],
                    reviews: [],
                  },
                ] as const)
              : ([404, { error: "PR not found" }] as const),
        },
        (provider) => provider.getChangeRequest({ ...target, number: 140 }),
      );
      assert.strictEqual(result.number, 140);
      assert.strictEqual(result.body, "Native body");
      assert.strictEqual(result.checksState, "failing");
      assert.deepStrictEqual(result.checks, []);
      assert.deepStrictEqual(result.mergeCapabilities, {
        merge: true,
        squash: true,
        rebase: false,
      });
      // Native when-green waits on FORGE-138 item 7.
      assert.deepStrictEqual(result.viewerPermissions.actions, ["merge", "draft", "close"]);
      assert.isFalse(fake.sent.some((r) => r.path === "/fg/prs" || r.path === "/fg/ci/gate"));
    }),
  );

  it.effect("falls back to the app listing when the server refuses a repository listing", () =>
    Effect.gen(function* () {
      const { result } = yield* run(
        {
          ...repositoryRoutes,
          "GET /fg/prs": (request: SentRequest) =>
            request.query.get("app") === null
              ? ([400, { error: "app query parameter required (or all=true)" }] as const)
              : ([
                  200,
                  {
                    prs: [
                      {
                        id: "cs-33",
                        title: "x",
                        status: "open",
                        createdAt: "2026-10-18T19:33:04.084Z",
                      },
                    ],
                  },
                ] as const),
          "GET /fg/prs/cs-33": detail(),
        },
        (provider) =>
          provider.listChangeRequests({
            ...target,
            state: "open",
            involvement: "all",
            viewer: "gmackie",
            limit: 10,
          }),
      );
      assert.deepStrictEqual(
        result.items.map((item) => item.number),
        [33],
      );
    }),
  );
});

describe("ForgeGraphPullRequestProvider merge-when-green and threads (FORGE-138 items 6–7)", () => {
  const native = (overrides: Record<string, unknown> = {}) =>
    detail({
      prBackend: "native",
      mergeStrategies: ["merge", "squash", "fast-forward"],
      ...overrides,
    });
  const withNumber = (body: unknown) => ({
    ...repositoryRoutes,
    ...byNumber,
    "GET /fg/prs/cs-33": body,
  });

  it.effect("schedules a native merge when green only on a server that reports autoMerge", () =>
    Effect.gen(function* () {
      const { result, fake } = yield* run(
        {
          ...withNumber(native({ autoMerge: null })),
          "POST /fg/prs/cs-33/merge": () =>
            [
              202,
              { merged: false, queued: false, scheduled: true, headSha: head, missing: ["review"] },
            ] as const,
        },
        (provider) =>
          Effect.gen(function* () {
            const permissions = yield* provider.getViewerPermissions(target);
            yield* provider.runAction({ ...target, action: "enable-auto-merge" });
            return permissions;
          }),
      );
      assert.deepStrictEqual(result.actions, ["merge", "enable-auto-merge", "draft", "close"]);
      assert.deepStrictEqual(
        fake.writes().map((write) => write.body),
        [{ strategy: "merge", whenGreen: true, expectedHeadSha: head }],
      );
    }),
  );

  it.effect("reports a pending request and cancels it", () =>
    Effect.gen(function* () {
      const armed = native({
        autoMerge: { headSha: head, strategy: "squash", requestedAt: "2026-10-18T21:00:00Z" },
      });
      const { result, fake } = yield* run(
        {
          ...withNumber(armed),
          "GET /fg/prs/cs-33/mergeability": {
            mergeable: "unknown",
            gate: { ok: false, missing: ["review"], approvals: 0 },
            strategies: ["merge", "squash", "fast-forward"],
            headSha: head,
            prBackend: "native",
            autoMerge: { headSha: head, strategy: "squash", requestedAt: "2026-10-18T21:00:00Z" },
          },
          "DELETE /fg/prs/cs-33/merge": { cancelled: true, autoMergeWithdrawn: true },
        },
        (provider) =>
          Effect.gen(function* () {
            const read = yield* provider.getChangeRequest(target);
            yield* provider.runAction({ ...target, action: "disable-auto-merge" });
            return read;
          }),
      );
      assert.isTrue(result.autoMergeEnabled);
      assert.strictEqual(result.autoMergeMethod, "squash");
      assert.deepStrictEqual(result.viewerPermissions.actions, [
        "merge",
        "disable-auto-merge",
        "draft",
        "close",
      ]);
      assert.deepStrictEqual(
        fake.writes().map((write) => `${write.method} ${write.path}`),
        ["DELETE /fg/prs/cs-33/merge"],
      );
    }),
  );

  it.effect("reports a Forgejo-backed merge when green and offers to cancel it", () =>
    Effect.gen(function* () {
      // FORGE-150: scheduled through ForgeGraph, with the strategy and head it was asked for.
      const throughForgeGraph = yield* run(
        withNumber(
          detail({
            autoMerge: {
              headSha: head,
              strategy: "squash",
              requestedAt: "2026-10-19T04:40:29Z",
              backend: "forgejo",
              source: "forgegraph",
            },
          }),
        ),
        (provider) => provider.getChangeRequest(target),
      );
      assert.isTrue(throughForgeGraph.result.autoMergeEnabled);
      assert.strictEqual(throughForgeGraph.result.autoMergeMethod, "squash");
      assert.include(throughForgeGraph.result.viewerPermissions.actions, "disable-auto-merge");
      assert.notInclude(throughForgeGraph.result.viewerPermissions.actions, "enable-auto-merge");

      // Scheduled in Forgejo's own UI: armed, but with no strategy or head to report.
      const inForgejo = yield* run(
        withNumber(
          detail({
            autoMerge: {
              headSha: null,
              strategy: null,
              requestedAt: "2026-10-19T04:40:29Z",
              backend: "forgejo",
              source: "forgejo",
            },
          }),
        ),
        (provider) => provider.getChangeRequest(target),
      );
      assert.isTrue(inForgejo.result.autoMergeEnabled);
      assert.isUndefined(inForgejo.result.autoMergeMethod);
      assert.include(inForgejo.result.viewerPermissions.actions, "disable-auto-merge");
    }),
  );

  it.effect("says a running merge can no longer be cancelled", () =>
    Effect.gen(function* () {
      const fake = fakeForgeGraph({
        ...withNumber(native({ autoMerge: { headSha: head, strategy: "merge" } })),
        "DELETE /fg/prs/cs-33/merge": () =>
          [409, { error: "Merge is running", code: "running" }] as const,
      });
      const error = yield* ForgeGraphPullRequestProvider.make.pipe(
        Effect.flatMap((provider) =>
          provider.runAction({ ...target, action: "disable-auto-merge" }),
        ),
        Effect.flip,
        Effect.provide(fake.layer),
      );
      assert.match(error.detail, /already running/u);
    }),
  );

  it.effect("reads mergeability, and stops asking a server that has no such route", () =>
    Effect.gen(function* () {
      const conflicting = yield* run(
        {
          ...withNumber(detail()),
          "GET /fg/prs/cs-33/mergeability": {
            mergeable: "conflicting",
            gate: { ok: true, missing: [], approvals: 1 },
            strategies: ["merge", "squash"],
            headSha: head,
            prBackend: "forgejo",
            autoMerge: null,
          },
        },
        (provider) => provider.getChangeRequest(target),
      );
      assert.strictEqual(conflicting.result.mergeability, "conflicting");
      assert.deepStrictEqual(conflicting.result.mergeCapabilities, {
        merge: true,
        squash: true,
        rebase: false,
      });
      assert.isFalse(conflicting.result.autoMergeEnabled);

      const older = yield* run(withNumber(detail()), (provider) =>
        Effect.gen(function* () {
          const first = yield* provider.getChangeRequest(target);
          yield* provider.getChangeRequest(target);
          return first;
        }),
      );
      assert.strictEqual(older.result.mergeability, "unknown");
      assert.isUndefined(older.result.autoMergeEnabled);
      assert.strictEqual(older.fake.sent.filter((r) => r.path.endsWith("/mergeability")).length, 1);
    }),
  );

  // Forgejo's API calls every WIP pull request unmergeable, which ForgeGraph relays as conflicting.
  it.effect("reads a WIP title as a draft whose mergeability is unknown, not conflicting", () =>
    Effect.gen(function* () {
      const conflicting = { mergeable: "conflicting", strategies: ["merge"], autoMerge: null };
      const wip = yield* run(
        {
          ...withNumber(detail({ title: "WIP: T3CODE-26: skip ledger tests", isDraft: false })),
          "GET /fg/prs/cs-33/mergeability": conflicting,
        },
        (provider) => provider.getChangeRequest(target),
      );
      assert.isTrue(wip.result.isDraft);
      assert.strictEqual(wip.result.mergeability, "unknown");

      const bracketed = yield* run(
        withNumber(detail({ title: "[wip] skip ledger tests" })),
        (provider) => provider.getChangeRequestSummary!(target),
      );
      assert.isTrue(bracketed.result.isDraft);

      // A native pull request's conflict is the merge engine's own finding, title or not.
      const native = yield* run(
        {
          ...withNumber(detail({ title: "WIP: skip ledger tests", prBackend: "native" })),
          "GET /fg/prs/cs-33/mergeability": conflicting,
        },
        (provider) => provider.getChangeRequest(target),
      );
      assert.strictEqual(native.result.mergeability, "conflicting");
    }),
  );

  const threaded = detail({
    comments: [
      {
        id: "c-1",
        parentId: null,
        author: "alice",
        body: "Why?",
        content: "Why?",
        filePath: "src/a.ts",
        line: 12,
        side: "new",
        lineNumber: "new:12",
        resolved: false,
        createdAt: "2026-10-18T20:00:00Z",
        updatedAt: "2026-10-18T20:00:00Z",
      },
      {
        id: "c-2",
        parentId: "c-1",
        author: "gmackie",
        body: "Because.",
        content: "Because.",
        filePath: "src/a.ts",
        line: 12,
        side: "new",
        lineNumber: "new:12",
        resolved: false,
        createdAt: "2026-10-18T20:05:00Z",
        updatedAt: "2026-10-18T20:05:00Z",
      },
      {
        id: "c-3",
        parentId: null,
        author: "alice",
        body: "LGTM overall",
        content: "LGTM overall",
        filePath: null,
        line: null,
        side: null,
        lineNumber: null,
        resolved: false,
        createdAt: "2026-10-18T20:10:00Z",
        updatedAt: "2026-10-18T20:10:00Z",
      },
    ],
  });

  it.effect("groups inline remarks into threads and replies to and resolves them", () =>
    Effect.gen(function* () {
      const { result, fake } = yield* run(
        {
          ...withNumber(threaded),
          "POST /fg/prs/cs-33/comments": () => [201, { id: "c-4" }] as const,
          "POST /fg/prs/cs-33/comments/c-1/resolve": () => [200, { comments: [] }] as const,
        },
        (provider) =>
          Effect.gen(function* () {
            const activity = yield* provider.getChangeRequestActivity(target);
            const permissions = yield* provider.getViewerPermissions(target);
            yield* provider.replyToThread({ ...target, threadId: "c-1", body: "Fixed." });
            yield* provider.setThreadResolution({ ...target, threadId: "c-1", resolved: true });
            return { activity, permissions };
          }),
      );
      assert.deepStrictEqual(
        result.activity.reviewThreads.map((thread) => [
          thread.id,
          thread.path,
          thread.line,
          thread.side,
          thread.comments.map((comment) => comment.id),
        ]),
        [["c-1", "src/a.ts", 12, "right", ["c-1", "c-2"]]],
      );
      assert.deepStrictEqual(
        result.activity.comments.filter((c) => c.kind !== "review").map((c) => [c.id, c.kind]),
        [
          ["c-1", "review-comment"],
          ["c-2", "review-comment"],
          ["c-3", "issue-comment"],
        ],
      );
      assert.isTrue(result.permissions.resolve);
      assert.deepStrictEqual(
        fake.writes().map((write) => [write.path, write.body]),
        [
          ["/fg/prs/cs-33/comments", { body: "Fixed.", parentId: "c-1" }],
          ["/fg/prs/cs-33/comments/c-1/resolve", { resolved: true }],
        ],
      );
    }),
  );

  it.effect(
    "refuses a thread reply on a server without threads instead of posting a loose comment",
    () =>
      Effect.gen(function* () {
        const fake = fakeForgeGraph({
          ...withNumber(
            detail({
              comments: [
                {
                  id: "c-1",
                  author: "alice",
                  content: "Why?",
                  filePath: "src/a.ts",
                  lineNumber: "new:12",
                  createdAt: "2026-10-18T20:00:00Z",
                },
              ],
            }),
          ),
        });
        const error = yield* ForgeGraphPullRequestProvider.make.pipe(
          Effect.flatMap((provider) =>
            provider.replyToThread({ ...target, threadId: "c-1", body: "Fixed." }),
          ),
          Effect.flip,
          Effect.provide(fake.layer),
        );
        assert.match(error.detail, /does not support review threads/u);
        assert.deepStrictEqual(fake.writes(), []);
      }),
  );
});

describe("ForgeGraph diffs and commits (FORGE-147)", () => {
  const withPull = (routes: Record<string, Route>) => ({
    ...repositoryRoutes,
    ...byNumber,
    "GET /fg/prs/cs-33": detail(),
    ...routes,
  });

  it.effect("reads the whole diff a page at a time", () =>
    Effect.gen(function* () {
      const { result, fake } = yield* run(
        withPull({
          "GET /fg/prs/cs-33/diff": (request: SentRequest) =>
            [
              200,
              request.query.get("cursor") === "bzo3"
                ? { status: "ready", headSha: head, patch: "diff --git b\n", nextCursor: null }
                : {
                    status: "ready",
                    headSha: head,
                    patch: "diff --git a\n",
                    truncated: false,
                    nextCursor: "bzo3",
                  },
            ] as const,
        }),
        (provider) =>
          Effect.all([provider.getDiff(target), provider.getDiff({ ...target, cursor: "bzo3" })]),
      );
      assert.deepStrictEqual(result, [
        { patch: "diff --git a\n", truncated: false, nextCursor: "bzo3" },
        { patch: "diff --git b\n", truncated: false, nextCursor: null },
      ]);
      const pages = fake.sent.filter((request) => request.path === "/fg/prs/cs-33/diff");
      assert.strictEqual(pages[0]?.query.get("maxBytes"), String(512 * 1024));
      assert.strictEqual(pages[1]?.query.get("cursor"), "bzo3");
    }),
  );

  it.effect("waits for a diff ForgeGraph is still computing", () =>
    Effect.gen(function* () {
      let asked = 0;
      const fiber = yield* run(
        withPull({
          "GET /fg/prs/cs-33/diff": () => {
            asked += 1;
            return asked < 3
              ? ([202, { status: "pending", headSha: head, retryAfter: 3 }] as const)
              : ([200, { status: "ready", headSha: head, patch: "p", nextCursor: null }] as const);
          },
        }),
        (provider) => provider.getDiff(target),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      const { result } = yield* Fiber.join(fiber);
      assert.strictEqual(result.patch, "p");
      assert.strictEqual(asked, 3);
    }),
  );

  it.effect("says what is missing: an older server, a pull request with no diff", () =>
    Effect.gen(function* () {
      const older = yield* run(withPull({}), (provider) =>
        provider.getDiff(target).pipe(Effect.flip),
      );
      assert.match(older.result.detail, /does not serve pull request diffs yet/u);

      const unavailable = yield* run(
        withPull({
          "GET /fg/prs/cs-33/diff": () =>
            [501, { error: "No diff source", code: "diff_unavailable", reason: "merged" }] as const,
        }),
        (provider) => provider.getDiff(target).pipe(Effect.flip),
      );
      assert.match(unavailable.result.detail, /no diff for this pull request/u);
    }),
  );

  it.effect("reads one commit's diff from its own route (FORGE-171)", () =>
    Effect.gen(function* () {
      const commitPath = `/fg/prs/cs-33/commits/${head}/diff`;
      let asked = 0;
      const fiber = yield* run(
        withPull({
          [`GET ${commitPath}`]: (request: SentRequest) => {
            asked += 1;
            return asked === 1
              ? ([202, { status: "pending", headSha: head, retryAfter: 3 }] as const)
              : ([
                  200,
                  {
                    status: "ready",
                    headSha: head,
                    baseSha: "a".repeat(40),
                    source: "forgejo",
                    commit: { sha: head, parents: ["a".repeat(40)], message: "feat: one" },
                    patch: `diff --git ${request.query.get("cursor") ?? "first"}\n`,
                    files: ["a.ts"],
                    truncated: false,
                    nextCursor: null,
                  },
                ] as const);
          },
        }),
        (provider) => provider.getDiff({ ...target, commit: head.toUpperCase(), cursor: "c2" }),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      const { result, fake } = yield* Fiber.join(fiber);
      assert.deepStrictEqual(result, {
        patch: "diff --git c2\n",
        truncated: false,
        nextCursor: null,
      });
      const sent = fake.sent.filter((request) => request.path === commitPath);
      assert.strictEqual(sent.length, 2);
      assert.strictEqual(sent[0]?.query.get("maxBytes"), String(512 * 1024));
      assert.isFalse(fake.sent.some((request) => request.path === "/fg/prs/cs-33/diff"));
    }),
  );

  it.effect("says why one commit's diff is missing", () =>
    Effect.gen(function* () {
      const outside = yield* run(
        withPull({
          [`GET /fg/prs/cs-33/commits/${head}/diff`]: () =>
            [404, { error: "Commit not in this PR" }] as const,
        }),
        (provider) => provider.getDiff({ ...target, commit: head }).pipe(Effect.flip),
      );
      assert.match(outside.result.detail, /does not list this commit/u);

      const older = yield* run(withPull({}), (provider) =>
        provider.getDiff({ ...target, commit: head }).pipe(Effect.flip),
      );
      assert.match(older.result.detail, /does not show one commit's changes yet/u);

      const short = yield* run(withPull({}), (provider) =>
        provider.getDiff({ ...target, commit: head.slice(0, 7) }).pipe(Effect.flip),
      );
      assert.match(short.result.detail, /full id/u);
      // Refused before anything is asked.
      assert.deepStrictEqual(short.fake.sent, []);
    }),
  );

  it.effect("lists commits in the activity, and none where they are not ready", () =>
    Effect.gen(function* () {
      const ready = yield* run(
        withPull({
          "GET /fg/prs/cs-33/commits": {
            status: "ready",
            headSha: head,
            totalCommits: 1,
            truncated: false,
            commits: [
              {
                sha: head,
                parents: ["a"],
                message: "feat: one\n\nbody",
                author: { name: "gmackie", email: "g@x", date: "2026-10-18T23:53:59-04:00" },
                committer: { name: "gmackie", email: "g@x", date: "2026-10-18T23:53:59-04:00" },
              },
            ],
            nextCursor: null,
          },
        }),
        (provider) => provider.getChangeRequestActivity(target),
      );
      assert.deepStrictEqual(ready.result.commits, [
        {
          oid: head,
          messageHeadline: "feat: one",
          committedDate: "2026-10-19T03:53:59.000Z",
          authors: [{ login: "gmackie", name: null, avatarUrl: null }],
        },
      ]);

      const pending = yield* run(
        withPull({
          "GET /fg/prs/cs-33/commits": () => [202, { status: "pending", retryAfter: 3 }] as const,
        }),
        (provider) => provider.getChangeRequestActivity(target),
      );
      assert.deepStrictEqual(pending.result.commits, []);
      const older = yield* run(withPull({}), (provider) =>
        provider.getChangeRequestActivity(target),
      );
      assert.deepStrictEqual(older.result.commits, []);
    }),
  );

  it.effect("sizes the pull request from the files ForgeGraph has ready, and never waits", () =>
    Effect.gen(function* () {
      const ready = yield* run(
        withPull({
          "GET /fg/prs/cs-33/files": {
            status: "ready",
            headSha: head,
            totals: { files: 2, additions: 19, deletions: 3 },
            truncated: false,
            files: [],
          },
        }),
        (provider) => provider.getChangeRequest(target),
      );
      assert.deepInclude(ready.result, { changedFiles: 2, additions: 19, deletions: 3 });

      const pending = yield* run(
        withPull({
          "GET /fg/prs/cs-33/files": () => [202, { status: "pending", retryAfter: 3 }] as const,
        }),
        (provider) => provider.getChangeRequest(target),
      );
      assert.deepInclude(pending.result, { changedFiles: 0, additions: 0, deletions: 0 });
      assert.lengthOf(
        pending.fake.sent.filter((request) => request.path === "/fg/prs/cs-33/files"),
        1,
      );
      const older = yield* run(withPull({}), (provider) => provider.getChangeRequest(target));
      assert.deepInclude(older.result, { changedFiles: 0 });
    }),
  );

  it.effect("posts a review's line comments after its head-pinned verdict", () =>
    Effect.gen(function* () {
      const { fake } = yield* run(
        withPull({
          "POST /fg/prs/cs-33/review": { id: "rv-1", verdict: "changes_requested" },
          "POST /fg/prs/cs-33/comments": { id: "c-1" },
        }),
        (provider) =>
          provider.submitReview({
            ...target,
            verdict: "request-changes",
            body: "Two things.",
            comments: [
              { path: "src/a.ts", position: { kind: "added", newLine: 4 }, body: "Why?" },
              {
                path: "src/b.ts",
                position: { kind: "context", oldLine: 9, newLine: 10, side: "left" },
                body: "Old one.",
              },
            ],
          }),
      );
      const [review, ...lineComments] = fake.writes();
      assert.strictEqual(review?.path, "/fg/prs/cs-33/review");
      assert.deepInclude(review?.body as object, {
        expectedHeadSha: head,
        verdict: "changes_requested",
        body: "Two things.",
      });
      assert.deepStrictEqual(
        lineComments.map((write) => [write.path, write.body]),
        [
          ["/fg/prs/cs-33/comments", { body: "Why?", filePath: "src/a.ts", line: 4, side: "new" }],
          [
            "/fg/prs/cs-33/comments",
            { body: "Old one.", filePath: "src/b.ts", line: 9, side: "old" },
          ],
        ],
      );
    }),
  );
});

describe("ForgeGraph reads a poll shares (T3CODE-53)", () => {
  const routes = (current: () => Record<string, unknown>) => ({
    ...repositoryRoutes,
    "GET /fg/prs/by-number": () => [200, current()] as const,
    "GET /fg/prs/cs-33/mergeability": { mergeable: "unknown", autoMerge: null },
    "GET /fg/ci/gate": { status: "pass", builds: [] },
    "POST /fg/prs/cs-33/comments": () => [201, { id: "c-9" }] as const,
  });
  const count = (sent: ReadonlyArray<SentRequest>, path: string) =>
    sent.filter((request) => request.method === "GET" && request.path === path).length;

  it.effect("reads a pull request once for a pass's reads, and afresh to write", () =>
    Effect.gen(function* () {
      const { fake } = yield* run(
        routes(() => detail()),
        (provider) =>
          Effect.gen(function* () {
            yield* Effect.all(
              [
                provider.getChangeRequestSummary!(target),
                provider.getChangeRequestChecks!(target),
                provider.getChangeRequest(target),
                provider.getChangeRequestActivity(target),
              ],
              { concurrency: "unbounded" },
            );
            yield* provider.getChangeRequestSummary!(target);
            // A write reads what it pins anew, and what it changed is not answered from before.
            yield* provider.comment({ ...target, body: "Done." });
            yield* provider.getChangeRequestSummary!(target);
            // A permission check answers as of now.
            yield* provider.getViewerPermissions(target);
          }),
      );
      assert.strictEqual(count(fake.sent, "/fg/prs/by-number"), 4);
      assert.strictEqual(count(fake.sent, "/fg/repositories/resolve"), 1);
      assert.strictEqual(count(fake.sent, "/fg/apps"), 1);
    }),
  );

  it.effect("reads a pull request again once its shared read is a few seconds old", () =>
    Effect.gen(function* () {
      const { fake } = yield* run(
        routes(() => detail()),
        (provider) =>
          Effect.gen(function* () {
            yield* provider.getChangeRequestSummary!(target);
            yield* TestClock.adjust("11 seconds");
            yield* provider.getChangeRequestSummary!(target);
          }),
      );
      assert.strictEqual(count(fake.sent, "/fg/prs/by-number"), 2);
    }),
  );

  it.effect("keeps a resolved repository for half an hour", () =>
    Effect.gen(function* () {
      const { fake } = yield* run(
        routes(() => detail()),
        (provider) =>
          Effect.gen(function* () {
            yield* provider.getChangeRequestChecks!(target);
            yield* TestClock.adjust("20 minutes");
            yield* provider.getChangeRequestChecks!(target);
            yield* TestClock.adjust("11 minutes");
            yield* provider.getChangeRequestChecks!(target);
          }),
      );
      assert.strictEqual(count(fake.sent, "/fg/repositories/resolve"), 2);
      assert.strictEqual(count(fake.sent, "/fg/apps"), 2);
      assert.strictEqual(count(fake.sent, "/fg/ci/gate"), 3);
    }),
  );

  it.effect("fingerprints a watch from one read that its detail read shares", () =>
    Effect.gen(function* () {
      let pull: Record<string, unknown> = detail({ ci: "running" });
      let byNumberReads = 0;
      const { result, fake } = yield* run(
        routes(() => {
          byNumberReads += 1;
          return pull;
        }),
        (provider) =>
          Effect.gen(function* () {
            const first = yield* provider.getChangeRequestWatchFingerprint!(target);
            yield* provider.getChangeRequest(target);
            const readsForPass = byNumberReads;
            yield* TestClock.adjust("2 minutes");
            const same = yield* provider.getChangeRequestWatchFingerprint!(target);
            pull = detail({ ci: "pass" });
            yield* TestClock.adjust("2 minutes");
            const checked = yield* provider.getChangeRequestWatchFingerprint!(target);
            pull = detail({
              ci: "pass",
              comments: [
                {
                  id: "c-1",
                  author: "alice",
                  body: "Why?",
                  createdAt: "2026-10-18T20:00:00Z",
                  updatedAt: "2026-10-18T20:00:00Z",
                },
              ],
            });
            yield* TestClock.adjust("2 minutes");
            const remarked = yield* provider.getChangeRequestWatchFingerprint!(target);
            return { first, same, checked, remarked, readsForPass };
          }),
      );
      // The pass read the pull request, its mergeability, and CI on the head: nothing twice.
      assert.strictEqual(result.readsForPass, 1);
      assert.deepStrictEqual(
        fake.sent
          .slice(0, 7)
          .map((request) => request.path)
          .toSorted(),
        [
          "/fg/apps",
          "/fg/ci/gate",
          "/fg/prs/by-number",
          "/fg/prs/cs-33/checks",
          "/fg/prs/cs-33/files",
          "/fg/prs/cs-33/mergeability",
          "/fg/repositories/resolve",
        ],
      );
      assert.deepStrictEqual(result.same, result.first);
      assert.notStrictEqual(result.checked!.status, result.first!.status);
      assert.strictEqual(result.checked!.remarks, result.first!.remarks);
      assert.strictEqual(result.remarked!.status, result.checked!.status);
      assert.notStrictEqual(result.remarked!.remarks, result.checked!.remarks);
    }),
  );
});
