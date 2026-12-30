import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { validateGrant, productionDomains } from "./gmacko-relay-access.ts";
import { configuration, compareInfrastructure } from "./gmacko-relay-package.ts";
import { acquireRelayToken } from "./gmacko-relay-issuer.ts";
import {
  reconcile,
  selectMergedChange,
  validateReceipt,
  verifyServing,
  verifyHealth,
} from "./gmacko-relay-release.ts";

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

it("requires exactly the two working production names on the pinned Worker", () => {
  const valid = Schema.is(productionDomains(worker.workerName));
  const old = {
    id: "first",
    zone_id: "zone-a",
    service: worker.workerName,
    environment: "production",
    enabled: true,
    previews_enabled: false,
    hostname: "relay.gmac.io",
  };
  const current = { ...old, id: "second", zone_id: "zone-b", hostname: "relay.blder.bot" };
  assert.isTrue(valid([current, old]));
  assert.isTrue(valid([old, current]));
  for (const invalid of [
    [old],
    [current],
    [old, old],
    [old, current, current],
    [old, { ...current, service: "other" }],
    [old, { ...current, enabled: false }],
    [old, { ...current, hostname: "relay.blder.bot.example.org" }],
  ]) {
    assert.isFalse(valid(invalid));
  }
});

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
    yield* Effect.flip(check([live, { ...old, created_on: live.created_on }]));
    yield* Effect.flip(check([old, split]));
    yield* Effect.flip(check([{ ...live, versions: [{ version_id: prior.id, percentage: 100 }] }]));
    yield* Effect.flip(check([live, { ...old, created_on: "2026-01-03T00:00:00Z" }]));
  }),
);

it.effect(
  "readiness and receipt recovery reject writer authority and expired metadata grants",
  () =>
    Effect.gen(function* () {
      const account = "com.cloudflare.api.account.test";
      const metadata = {
        effect: "allow",
        permission_groups: [{ id: "da1261c3d38544a4bba805b22566f8b6" }],
        resources: { [account]: "*" },
      } as const;
      const editor = {
        effect: "allow",
        permission_groups: [{ id: "7e79ec33834341f28dd431ab73884400" }],
        resources: { [account]: { "com.cloudflare.edge.worker.script.relay": "*" } },
      } as const;
      const grant = {
        id: "issued",
        status: "active",
        issued_on: "1970-01-01T00:00:00Z",
        expires_on: "1970-01-01T00:55:00Z",
        policies: [metadata],
      } as const;
      const check = (details: Parameters<typeof validateGrant>[0]) =>
        validateGrant(details, "issued", "test");
      yield* check(grant);
      for (const invalid of [
        { id: "different" },
        { expires_on: null },
        { expires_on: "1970-01-01T00:09:00Z" },
        { expires_on: "1970-01-01T02:00:00Z" },
        { policies: [metadata, editor] },
        { policies: [editor] },
        { policies: [{ ...metadata, resources: { "com.cloudflare.api.account.*": "*" } }] },
      ] as const)
        yield* Effect.flip(check({ ...grant, ...invalid }));
    }),
);

it.effect("an exact serving version and healthy DB are both necessary", () =>
  Effect.gen(function* () {
    const body = '{"ok":true,"service":"relay"}';
    yield* verifyHealth(worker.versionId, 200, worker.versionId, body);
    yield* Effect.flip(verifyHealth(worker.versionId, 200, undefined, body));
    yield* Effect.flip(verifyHealth(worker.versionId, 200, prior.id, body));
    yield* Effect.flip(verifyHealth(worker.versionId, 500, worker.versionId, body));
    yield* Effect.flip(
      verifyHealth(worker.versionId, 200, worker.versionId, '{"ok":false,"service":"relay"}'),
    );
  }),
);

it.effect("reconciles only the recorded successor and complete existing receipt evidence", () =>
  Effect.gen(function* () {
    const predecessor = { ...worker, deploymentId: prior.id, versionId: current.id };
    const operationId = "66666666-6666-4666-8666-666666666666";
    const intent = JSON.stringify({
      operationId,
      targetId: lane.targetId,
      predecessor,
      commit: release.commit,
      changes: [current],
    });
    const queued = {
      ...pr,
      outcome: "queued",
      targets: { [lane.targetId]: { outcome: "queued", proof: "exact", eventId: "fge_test" } },
    };
    const evidence = {
      operationId,
      deploymentId: lane.deploymentId,
      release: { ...release, changes: [current] },
      reports: [
        {
          lookup: JSON.stringify({
            changesets: [{ ...current, sourceBranch: "relay", targetBranch: "custom-local" }],
          }),
          preview: JSON.stringify(plan),
          queued: JSON.stringify({ ...plan, dryRun: false, report: { prs: [queued] } }),
        },
      ],
    };
    const text = JSON.stringify(evidence);
    assert.strictEqual(yield* reconcile(intent, text, worker, predecessor), operationId);
    yield* Effect.flip(reconcile(intent, text, worker, undefined));
    yield* Effect.flip(
      reconcile(intent, text, worker, { ...predecessor, versionId: lane.deploymentId }),
    );
    yield* Effect.flip(reconcile(intent, text, predecessor, predecessor));
    for (const mismatch of [
      { operationId: prior.id },
      { reports: [] },
      { release },
      { deploymentId: worker.deploymentId },
    ])
      yield* Effect.flip(
        reconcile(intent, JSON.stringify({ ...evidence, ...mismatch }), worker, predecessor),
      );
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

it.effect("requires an unchanged target, complete binding inventory and migration baseline", () =>
  Effect.gen(function* () {
    const digest = "sha256:" + "a".repeat(64);
    const changed = "sha256:" + "b".repeat(64);
    const bindings = Object.fromEntries(
      Object.entries(configuration.requiredBindings).map(([name, type]) => [
        name,
        { type, digest },
      ]),
    );
    const baseline = {
      stage: "staging",
      targetDigest: digest,
      configurationDigest: digest,
      bindings,
      settingsDigest: digest,
      secretVersionsDigest: digest,
      routesDigest: digest,
      migrationsDigest: digest,
      triggersDigest: digest,
    };
    const text = JSON.stringify(baseline);
    yield* compareInfrastructure(text, text, digest);
    yield* Effect.flip(compareInfrastructure(text, text, changed));
    for (const drift of [
      { stage: "production" },
      { targetDigest: changed },
      { migrationsDigest: changed },
      { routesDigest: changed },
      { secretVersionsDigest: changed },
      { bindings: { ...bindings, extra: { type: "plain_text", digest } } },
      { bindings: { ...bindings, CF_VERSION_METADATA: { type: "plain_text", digest } } },
    ])
      yield* Effect.flip(
        compareInfrastructure(text, JSON.stringify({ ...baseline, ...drift }), digest),
      );
    const incomplete = JSON.stringify({ ...baseline, bindings: {} });
    yield* Effect.flip(compareInfrastructure(incomplete, incomplete, digest));
    const withBinding = (name: string, type: string) =>
      JSON.stringify({ ...baseline, bindings: { ...bindings, [name]: { type, digest } } });
    const optional = withBinding("RELAY_DOMAIN", "secret_text");
    yield* compareInfrastructure(optional, optional, digest);
    const tunnelZone = withBinding("RELAY_BLDER_TUNNEL_ZONE_ID", "plain_text");
    yield* compareInfrastructure(tunnelZone, tunnelZone, digest);
    yield* Effect.flip(compareInfrastructure(tunnelZone, text, digest));
    for (const unlisted of [
      withBinding("RELAY_BLDER_TUNNEL_ZONE_ID", "secret_text"),
      withBinding("RELAY_DOMAIN", "plain_text"),
      withBinding("UNLISTED", "secret_text"),
    ])
      yield* Effect.flip(compareInfrastructure(unlisted, unlisted, digest));
  }),
);
