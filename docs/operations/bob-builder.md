# One private Builder edit

Use this profile for a single approved documentation edit on a dedicated T3
host. It sends the assignment and one tracked Markdown file to the OpenAI
Responses API. The model can return replacement text. It has no tools,
shell, MCP access, repository credential or publication action. The host
produces a private checkpoint and a receipt on the original Bob thread.

## Prepare the host

1. Follow [Connecting an environment to Bob](bob-coordination.md) to bind
   the environment, project and repository. Use a clean, isolated, trusted
   Git project with no scripts, hooks, filters, other writers or secrets.
   Keep the T3 state directory outside the project and persist it across
   restarts. Use a separate project and credential for each trial.
2. Set the project override
   `projectSettingsOverrides.<projectId>.providerInstances.bobBuilder.enabled`
   to `true`. Leave the global `providerInstances.bobBuilder` entry absent.
   An ordinary registration under this name takes precedence and blocks
   Builder admission. The managed driver policy must also permit Builder.
   This build excludes the private adapter when a managed allowlist names
   only ordinary provider drivers. Preserve the administrator's policy.
3. Get approval for the file, source disclosure, payer, current upper-bound
   price, token limits, deadline and maximum spend. Configure the same limits
   and approved base in Bob. Its budget covers all admitted attempts. T3
   enforces the bound for each attempt. Keep the provider account scoped to
   this work and check the current price and data handling terms before use.
4. In the T3 state directory provision `bob-builder.json` as an owner-only
   regular file with mode `0600`. Use a host secret manager. Its JSON object
   needs `apiKey` for the scoped provider project, the T3 `projectId`, and the
   reviewed `payerId`, `priceId`, `inputMicrosPerToken`, `outputMicrosPerToken`
   and `expiresAt`. The credential terms must match the grant and cover its
   entire lifetime. Keep this file out of source, command lines, profile
   responses, logs and evidence.

Add an entry such as `writer` under `executionProfiles` in
`bob-coordination.json`. Use the following fields.

| Field                                                         | Required value                                                                           |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `modelSelection`                                              | `{"instanceId":"bobBuilder","model":"gpt-4.1-mini-2025-04-14"}` with no options          |
| `runtimeMode`                                                 | `approval-required`                                                                      |
| `publication`                                                 | `{"mode":"disabled"}`                                                                    |
| `subjects`                                                    | A list containing the authenticated Bob controller subject                               |
| `builder.path`                                                | One root-level regular file such as `README.md`, up to 256 KiB, tracked as mode `100644` |
| `builder.baseRevision`                                        | The exact 40-character lowercase Git commit ID approved in Bob                           |
| `builder.payerId`, `builder.priceId`                          | Reviewed identifiers of up to 128 ASCII letters, digits or `_.:-`                        |
| `builder.currency`                                            | `USD`                                                                                    |
| `builder.inputMicrosPerToken`, `builder.outputMicrosPerToken` | Positive whole microdollars per token, rounded up to bound the price                     |
| `builder.maxInputTokens`, `builder.maxOutputTokens`           | Positive integers totaling at most 1,047,576 with 16 to 32,768 output tokens             |
| `builder.maxCostCents`                                        | Positive integer covering the worst-case charge                                          |
| `builder.expiresAt`                                           | Future UTC timestamp ending in `Z`                                                       |

For the worst case, multiply each token limit by its respective rate, sum
the products, divide by 10,000 and round up to whole cents. A profile query
checks the configuration without contacting the provider. Pin the returned
policy digest and store ID on the assignment. A successful query alone
cannot establish provider access or qualify the host for production.

## Approve, observe and reconcile

Review the original assignment, exact file and account before answering
the pending question. Send `{"edit":"approve"}` or `{"edit":"decline"}` in
the Bob control's `answers` with the outer request ID as `questionId`. Only
answer and cancel controls are available. The live question cannot be
resumed after a restart.

Approval permits an input count and at most one generation request. Both
send the same assignment and Markdown over HTTPS to `api.openai.com`.
Generation requests set `store` to `false`. T3 checks the working tree,
index, untracked files, live policy and accepted cancellation controls before
generation. A rejected Stop has no effect. Check the passive execution
status against the original request, thread and store.

T3 records the approved path and the Git blob ID of the exact returned
bytes before replacing the file. A successful checkpoint must have the
approved base as its only parent and contain only that edit in mode
`100644`. A different path, mode, output or extra change fails the receipt
and prevents candidate export. Usage remains available. Collect the receipt
and verify the candidate and file diff independently before any further use.

- A terminal attempt that stopped before generation reports zero usage.
- A settled generation reports the provider response ID, actual token
  counts and the charge computed at the reviewed rates. The provider invoice
  may be lower. An unusable result can still incur a charge.
- A report outside the grant leaves usage in `conflict`. T3 preserves
  the reported counts, response ID and calculated cost when representable,
  refuses the edit and keeps the attempt on hold for billing review.
- An in-flight or lost generation response leaves usage `unknown`. Retain
  the full reservation. Reconcile with the provider and the original T3
  store before approving further work. Never resend the job to recover a
  missing response or clear its durable claim.

To stop work, withdraw the host credential, cancel through Bob with a
current authorized session, and disable the project override. A request
already sent may still incur a charge. Retain the disabled-publication
profile and durable state until receipts and usage have been collected.

## Offline verification

Run `vp test run apps/server/src/coordination/BuilderAdapter.test.ts` for
the disposable Git, SQLite, native question, checkpoint and usage tests.
An in-process HTTP fixture replaces the provider. A separately approved
live trial is still required for provider and billing qualification.
