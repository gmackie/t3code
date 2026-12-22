import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { validateGrant } from "./gmacko-relay-access.ts";
import { acquireRelayToken } from "./gmacko-relay-issuer.ts";
import { selectMergedChange, validateReceipt, verifyServing } from "./gmacko-relay-release.ts";

const worker = {
  workerName: "test-worker",
  accountId: "test-account",
  deploymentId: "11111111-1111-4111-8111-111111111111",
  versionId: "22222222-2222-4222-8222-222222222222",
};
const current = { id: "33333333-3333-4333-8333-333333333333", headSha: "a".repeat(40) };
const prior = { id: "44444444-4444-4444-8444-444444444444", headSha: "b".repeat(40) };
const release = { worker, commit: current.headSha, changes: [current, prior] } as const;
const lane = {
  targetId: "bba5e326-6222-4e52-877d-f4def3ef9874",
  deploymentId: "55555555-5555-4555-8555-555555555555",
  stage: "production",
  commitSha: release.commit,
  artifact: worker.versionId,
  health: { status: "passed", url: "https://relay.gmac.io/health" },
};
const pr = {
  changesetId: current.id,
  mergeCommitSha: current.headSha,
  prUrl: "https://example.org/pulls/2",
  outcome: "would_credit",
  targets: { [lane.targetId]: { outcome: "would_credit", proof: "exact" } },
};
const plan = { dryRun: true, refusals: [], targets: [lane], report: { prs: [pr] } };

it.effect("the branch tip cannot claim a PR receipt or hide ambiguous merges", () =>
  Effect.gen(function* () {
    const merge = { ...current, sourceBranch: "relay-fix", targetBranch: "custom-local" };
    const branch = { ...merge, id: prior.id, sourceBranch: "custom-local" };
    const select = (...changesets: ReadonlyArray<typeof merge>) =>
      selectMergedChange(JSON.stringify({ changesets }), current.headSha);
    assert.deepStrictEqual(yield* select(branch, merge), current);
    assert.deepStrictEqual(yield* select(merge), current);
    yield* Effect.flip(select(branch));
    yield* Effect.flip(select(merge, { ...merge, id: prior.id, sourceBranch: "another-fix" }));
    yield* Effect.flip(select({ ...merge, headSha: prior.headSha }));
    yield* Effect.flip(select({ ...merge, targetBranch: "main" }));
  }),
);

it.effect("only accepts a scoped plan for the intended healthy production release", () =>
  Effect.gen(function* () {
    const check = (body: unknown) =>
      validateReceipt(JSON.stringify(body), release, current, lane.deploymentId, true);
    yield* check(plan);
    for (const mismatch of [
      { deploymentId: worker.deploymentId },
      { commitSha: prior.headSha },
      { artifact: prior.id },
      { health: { ...lane.health, status: "failed" } },
      { health: { ...lane.health, url: "https://example.org/health" } },
    ]) {
      yield* Effect.flip(check({ ...plan, targets: [{ ...lane, ...mismatch }] }));
    }
    const other = { ...pr, targets: { ...pr.targets, nightly: { outcome: "would_credit" } } };
    for (const prs of [
      [pr, other],
      [other],
      [{ ...pr, mergeCommitSha: prior.headSha }],
      [{ ...pr, changesetId: prior.id }],
    ]) {
      yield* Effect.flip(check({ ...plan, report: { prs } }));
    }
    yield* Effect.flip(check({ ...plan, refusals: ["deployment changed"] }));
  }),
);

it.effect("an earlier merge needs queued ancestry evidence with a signed event ID", () =>
  Effect.gen(function* () {
    const check = (proof: string, eventId?: string, dryRun = false) => {
      const outcome = dryRun ? "would_credit" : "queued";
      const receipt = {
        changesetId: prior.id,
        mergeCommitSha: prior.headSha,
        prUrl: "https://example.org/pulls/1",
        outcome,
        targets: { [lane.targetId]: { outcome, proof, eventId } },
      };
      const text = JSON.stringify({ ...plan, dryRun, report: { prs: [receipt] } });
      return validateReceipt(text, release, prior, lane.deploymentId, false);
    };
    yield* Effect.flip(check("ancestor", undefined, true));
    yield* Effect.flip(check("ancestor"));
    yield* Effect.flip(check("exact", "fge_test"));
    assert.include(yield* check("ancestor", "fge_test"), "fge_test");
  }),
);

it.effect("the newest Cloudflare deployment must serve one version at 100% in either order", () =>
  Effect.gen(function* () {
    const live = {
      id: worker.deploymentId,
      created_on: "2026-01-02T00:00:00Z",
      versions: [{ version_id: worker.versionId, percentage: 100 }],
    };
    const old = { ...live, id: lane.deploymentId, created_on: "2026-01-01T00:00:00Z" };
    const split = {
      ...live,
      versions: [
        { version_id: worker.versionId, percentage: 90 },
        { version_id: prior.id, percentage: 10 },
      ],
    };
    const check = (rows: ReadonlyArray<typeof live>) => verifyServing(worker, JSON.stringify(rows));
    yield* check([live, old]);
    yield* check([old, live]);
    yield* Effect.flip(check([old, split]));
    yield* Effect.flip(check([{ ...live, versions: [{ version_id: prior.id, percentage: 100 }] }]));
    yield* Effect.flip(check([live, { ...old, created_on: "2026-01-03T00:00:00Z" }]));
  }),
);

it.effect("a relay writer must be short lived and edit only the pinned script", () =>
  Effect.gen(function* () {
    const account = "com.cloudflare.api.account.test";
    const script = "com.cloudflare.edge.worker.script.relay";
    const edit = {
      effect: "allow",
      permission_groups: [{ id: "7e79ec33834341f28dd431ab73884400" }],
      resources: { [account]: { [script]: "*" } },
    } as const;
    const metadata = {
      effect: "allow",
      permission_groups: [{ id: "da1261c3d38544a4bba805b22566f8b6" }],
      resources: { [account]: "*" },
    } as const;
    const grant = {
      id: "issued",
      status: "active",
      issued_on: "1970-01-01T00:00:00Z",
      expires_on: "1970-01-01T00:55:00Z",
      policies: [metadata, edit],
    } as const;
    const check = (details: Parameters<typeof validateGrant>[0]) =>
      validateGrant(details, "issued", "test", "relay", false);
    yield* check(grant);
    const readOnly = { ...grant, policies: [metadata] };
    yield* validateGrant(readOnly, "issued", "test", "relay", true);
    yield* Effect.flip(check(readOnly));
    yield* Effect.flip(validateGrant(grant, "issued", "test", "relay", true));
    for (const invalid of [
      { id: "different" },
      { expires_on: null },
      { expires_on: "1970-01-01T00:09:00Z" },
      { expires_on: "1970-01-01T02:00:00Z" },
      { policies: [metadata, { ...edit, resources: { [account]: "*" } }] },
      {
        policies: [metadata, { ...edit, resources: { [account]: { [script]: "*", other: "*" } } }],
      },
      {
        policies: [
          metadata,
          edit,
          { ...metadata, permission_groups: [{ id: "5bc3f8b21c554832afc660159ab75fa4" }] },
        ],
      },
    ] as const)
      yield* Effect.flip(check({ ...grant, ...invalid }));
  }),
);

it.effect("revoke a created token even if its value is missing or the release fails", () =>
  Effect.gen(function* () {
    for (const value of [null, "", "two values", "usable"]) {
      const revoked: Array<string> = [];
      const attempt = acquireRelayToken(Effect.succeed({ id: "issued", value }), (id) =>
        Effect.sync(() => revoked.push(id)),
      ).pipe(Effect.andThen(Effect.fail("release failed")), Effect.scoped);
      const reason = yield* Effect.flip(attempt);
      assert.strictEqual(reason === "release failed", value === "usable");
      assert.deepStrictEqual(revoked, ["issued"]);
    }
  }),
);
