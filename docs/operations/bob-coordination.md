# Connecting an environment to Bob

Configure `<T3 state directory>/bob-coordination.json` on each environment.
The default state directory is `<T3 home>/userdata`. Keep this operator-owned
file private; credentials are never returned to clients or stored in execution payloads.

```json
{
  "coordinator": {
    "baseUrl": "http://bob.internal:4780",
    "authToken": "<Bob viewer principal token>"
  },
  "receiptCoordinator": {
    "baseUrl": "http://bob.internal:4780",
    "authToken": "<Bob environment receipt principal token>"
  },
  "projects": {
    "<T3 project ID>": {
      "target": {
        "environmentId": "<this T3 environment ID>",
        "projectId": "<T3 project ID>",
        "repository": { "integrationId": "forgejo", "repositoryId": "<owner>/<repository>" }
      },
      "issueProject": {
        "integrationId": "kanbanger",
        "workspaceId": "<workspace ID>",
        "teamId": "<team ID>",
        "projectId": "<Kanbanger project ID>"
      }
    }
  },
  "executionProfiles": {
    "planner": {
      "modelSelection": { "instanceId": "devReplay", "model": "question" },
      "runtimeMode": "approval-required",
      "subjects": ["<authenticated T3 controller subject>"],
      "publication": { "mode": "disabled" }
    }
  }
}
```

For the private Bob workbench, omit `coordinator` and `receiptCoordinator`.
Bob reads the terminal receipt through passive status. Match the exact Forgejo
owner and repository in Bob's issue grant and in T3. Use a disposable project
without setup or settle scripts. Keep the T3 state directory across restarts.

This restricted pilot uses the bundled local ACP replay provider. Its enabled
`devReplay` instance must point to the server's Node executable with only the
bundled `apps/server/scripts/dev-replay-agent.ts` argument, no extra environment
and no model options. Supported scenarios are `question`, `todo-list`,
`multi-turn` and `bench-stream`. Use a source checkout with a disposable Git
project. An ordinary provider's runtime mode alone cannot enforce these limits.
Unsupported providers, missing subjects and legacy profiles without publication
policy fail closed. Existing private receipts remain readable. Reconcile old
pending attempts before issuing new work.

For coordinator push delivery, Bob's viewer and receipt principals must share the same owner/workspace policy.
Only the receipt principal should allow `RecordExecutionReceipt`, and its trusted
context must bind `receiptEnvironmentId` to this environment. Configure Bob's
explicit `DispatchOnce` CLI with exact target bindings and a T3 service credential
with `orchestration:read` and `orchestration:operate` scopes. Preserve that credential's
subject on rotation: native admission lookup is scoped to the authenticated subject.
Check for durable SubmitExecution and FindExecution and each additional
operation in the capabilities reply. FindExecution can recover a launch.
For observation use `POST /api/v1/execution/requests/status` with the same
lookup body and read scope. Pending admissions stay pending on this route.

Before submission use `POST /api/v1/execution/profiles/query` with operate
scope, contract version `1`, `environmentId`, `executionProfileId` and the full
`target`. Pin the verified target, `policyDigest` and `storeId`. Send
`x-bob-store-id` on every call and `x-bob-policy-digest` on submission. A
different store, changed profile, expired or revoked original launch session
or removed project blocks pending recovery. Treat only an authenticated
`NotFound` from the pinned store as absence.

Use `POST /api/v1/execution/requests/control` with operate scope. Each command
names its attempt, execution, root thread, expected T3 event sequence and UTC
expiry. Send the command ID as `Idempotency-Key`. Retry an identical payload
after a lost response. Use the outer pending request ID as `questionId` and
key answers by the inner question IDs. Pause and drain both request a native
interrupt and hold the queue. Wait for the confirmed interrupt, settled child
work and a ready root checkpoint before resuming with that checkpoint ID.
Cancel requests Stop for the whole thread. Read the observed status before
assuming a stop has completed.

An execution stays open while its thread awaits background work, a subagent, an
answerable question or a continuation after a T3 restart, and settles on the run that
finishes the work. A Claude Monitor counts as awaited until it ends or is stopped.
Other commands count only when the agent marks them with `t3_background_wait`.

The terminal receipt worker records that run's immutable root checkpoint,
preserves a Git bundle in `bob-evidence/<SHA256(requestId)>.bundle`, and sends the
same durable outbox payload until Bob acknowledges its event and sequence.
Private profiles also capture a receipt without a receipt coordinator. Its
owner can read it through status. The checkpoint commit appears in
`sourceSnapshot` and `treeDigest` is SHA256 of `git-tree:<Git tree object ID>`.
Only a separate successful publication supplies a `publishedHead`.

## Private verification

For an unpublished successful candidate, look for one
`t3-private-candidate:sha256:<digest>` in the committed receipt's evidence.
The verifier needs the pinned base independently. No candidate reference is
issued when the checkpoint cannot be reduced to an incremental bundle with
one base boundary and at most 32 MiB. The full local evidence stays private.

An operator grants a distinct authenticated verifier read access by adding
one entry to `verifierGrants` in the same file. Include `contractVersion` of
`1`, `environmentId`, `requestId`, `attemptId`, `executionId`, `audience`
(the verifier subject), `repository`, `baseRevision`, `commitSha`, `treeDigest`,
`artifactDigest` (lowercase SHA256 hex) and `expiresAt` (UTC). The verifier
posts the same fields except the last two to
`/api/v1/execution/requests/bundle`. Check the returned grant against the
approved values and verify the SHA256 of the decoded `bundleBase64`. In an
isolated repository import the trusted base, then the single
`refs/heads/candidate` bundle. Verify commit, ancestry, tree digest and clean
checkout before evaluating anything. Remove the grant to revoke retries.

## Reviewed publication

Only a separately reviewed profile may set `publication` to an object with
`mode` of `reviewed`, the exact `repository` binding, `branch` and `remoteUrl`.
This requires a pinned profile digest, `source-control:write`, the configured
receipt coordinator and a live grant. Full-access profiles can run tools and
shells freely. Keep those profiles outside the restricted pilot. For reviewed
publication, Git's configured origin, effective fetch URL and every push URL
must agree with the grant. A new pull request starts as a draft with a
`WIP:` title. Removing the grant prevents subsequent publication attempts and
cannot retract existing external effects.

To exercise the restricted path without a live service, run
`vp test run apps/server/src/coordination/ExecutionSmoke.test.ts`. It uses a
temporary project and a local in-process HTTP handler with real session
validation, the T3 worker and the bundled replay subprocess.

Agents use `bob_coordination` through T3 MCP, including the existing
`acp-mcp-call bob_coordination '<operation JSON>'` CLI transport. It restricts
plans to the caller's project and requires a live full-access/default caller for
mutations. Operations use the ForgeC schema in `packages/contracts/src/bob`;
regenerate types with `node scripts/sync-bob-contract.mjs <Bob generated directory>`
and verify with `node scripts/sync-bob-contract.mjs --check`. Bob's ForgeC compiler
pin and generated schema remain the contract source.
