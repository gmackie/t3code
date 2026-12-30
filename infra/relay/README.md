# T3 Connect Relay

> [!NOTE]
> Sign in to T3 Connect from the app under Settings > Sharing & access.

The relay is the hosted control plane for T3 Connect. It helps clients discover and connect to
remote environments, manages the cloud-side records needed for those connections, and delivers
optional mobile notifications and Live Activities.

The relay is intentionally not in the hot path for normal T3 Code traffic. After a client connects,
regular API and WebSocket traffic goes directly between that client and the selected environment.
See the [T3 Connect architecture note](../../docs/internals/06_t3-connect.md) for the larger system
design.

## Responsibilities

The relay currently owns:

- Linking T3 Code environments to a cloud account.
- Provisioning and tracking managed environment endpoints.
- Issuing short-lived credentials used to connect clients to linked environments.
- Listing linked environments and registered mobile devices for an account.
- Registering mobile notification preferences and APNs or FCM tokens.
- Receiving published agent activity and delivering notifications or Live Activity updates.
- Brokering optional shared Gmacko Portal access for Nathan accounts.
- Persisting relay state and exposing relay-specific traces for diagnostics.

The environment server and relay have separate credentials and trust boundaries. Read
[Environment Authentication Profile](../../docs/internals/04_environment-auth.md) before changing token,
credential, or authorization behavior.

## Code Map

- [`alchemy.run.ts`](./alchemy.run.ts) defines the deployed Alchemy stack.
- [`src/worker.ts`](./src/worker.ts) wires Cloudflare bindings, runtime layers, queues, and HTTP APIs.
- [`src/http/Api.ts`](./src/http/Api.ts) contains the relay HTTP handlers and authentication
  boundaries.
- [`src/environments`](./src/environments) contains environment linking, credentials, endpoint
  provisioning, and connection flows.
- [`src/agentActivity`](./src/agentActivity) contains mobile device registration, activity state,
  APNs and FCM delivery, and queue processing.
- [`src/auth`](./src/auth) contains relay token and DPoP proof handling.
- [`src/persistence/schema.ts`](./src/persistence/schema.ts) defines persisted relay state. Keep
  schema and migration changes together.

Shared request and response schemas live in
[`packages/contracts/src/relay.ts`](../../packages/contracts/src/relay.ts). Shared client-side relay
calls live in
[`packages/client-runtime/src/relay/managedRelay.ts`](../../packages/client-runtime/src/relay/managedRelay.ts).

## Working Locally

Install dependencies from the repository root, then run relay-focused checks from this directory:

```sh
vp install
cd infra/relay
vp test run
```

To run a smaller test set while iterating:

```sh
vp test run stories/AuthAndLinking.story.ts
```

Story suites (`stories/*.story.ts`) boot the real relay runtime (`src/runtime.ts`) via
`testkit/story/Story.ts` against migrated in-memory Postgres (`PGlite`) and real SQLite
`HookInboxStore`, faking only external boundaries (`IdentityProvider`, Cloudflare,
APNs/FCM/T3 Chat/Axiom HTTP).

To run the opt-in live E2E suite against a real deployed personal/preview stage (Cloudflare +
PlanetScale + Clerk, hard-guarded against `prod`):

```sh
RELAY_LIVE_URL=https://relay-dev-$USER.<your-zone> CLERK_SECRET_KEY=sk_test_... \
  vp run --filter t3code-relay test:live
```

Pass `RELAY_LIVE_CLERK_USER_ID` (required when `CLERK_SECRET_KEY` is a `sk_live_*` key, so live
Clerk never receives ephemeral user create/delete webhooks) or `RELAY_LIVE_CLERK_TOKEN`. With a
`sk_test_*` key, omitting both mints and deletes an ephemeral Clerk user. Set `RELAY_LIVE_DEPLOY=1`
(with Alchemy stage env configured) to run a full Alchemy deploy → verify → destroy cycle
(`NO_DESTROY=1` keeps the stage for debugging).

Before considering a change complete, run the repository-wide checks from the root:

```sh
vp run check
```

Backend changes should include tests. Prefer testing the real business logic with external
dependencies represented at their boundary rather than mocking internal behavior.

## GMACKO relay API

Keep the legacy release host disabled. Leave `/etc/t3-relay/ready` absent. Do not install a
Forge login, a state-store bearer, production settings or a Cloudflare profile on the runner.
The stack still refuses direct writes to the production API. An older checkout with independent
write permission can bypass that guard. Keep the current accounts and administrator recovery
intact until a separately approved handover proves one writer.

### Build and compare without credentials

Use a clean, protected Forgejo checkout of `gmackie/t3code` at the fetched `origin/custom-local`
merge with the Node and pnpm versions pinned in the root package. Install the frozen lockfile
in a disposable builder. Run these commands from the root with an output path outside the checkout.
The builder needs no Cloudflare, Alchemy, Git or Forge credentials.

```sh
node scripts/gmacko-relay-package.ts --output "$out"
node scripts/gmacko-relay-package.ts --output "$out" --verify \
  --baseline "$reviewed" --observed "$readback"
```

The build runs twice with isolated child environments. The last output line is the SHA-256
of the exact manifest bytes. Verification rebuilds and compares every file. For work on a
branch, use `--fixture` on both commands. Its distinct manifest schema must never qualify
for upload. Runway must validate the eligible merge independently. Local Git references
alone cannot prove provenance.

The [relay package workflow](../../.forgejo/workflows/gmacko-relay-package.yml) runs the same
build and the relay release tests on CI runners after every merge, and keeps the files for 90
days. Start it by hand on `custom-local` after the nightly upstream sync. Its `submit` job
stays off until the owner sets the `RELAY_SOURCE_URL` repository variable. It is a build to compare against, not the
protected source that Runway and Verify read from.

The build fails if `worker.js` is over 3,100,000 bytes. Llavero sends it as base64, and the
Cloudflare MCP server rejects requests over 4,194,304 bytes. Find what grew before raising the limit.

Only `worker.js` is an upload part. Compare its name, type, byte length and digest with
independent provider readback. Reject extra or missing parts. `configuration.json` lists
the bindings every relay has (`requiredBindings`) and those that depend on its stage and settings
(`optionalBindings`), by name and type. An installation has all of the first, some of the second
and nothing else. It needs the DNS zone's `zoneId` and `name` bindings under one of their two
spellings: `ManagedEndpointZone_*` on the `prod` stage, `ref_ManagedEndpointZone…` on any other.
Each environment also needs a protected, complete installation baseline
including the physical target, Alchemy stage and stack, optional configuration, secret
version references and generated bindings. Compare two independently obtained, redacted
[Snapshot](../../scripts/gmacko-relay-package.ts) documents. For every binding record its
name as the key, its type and the digest of its approved non-secret configuration. Use
`sha256:<lowercase hex>` throughout. Never supply secret values. An offline match proves
equality of those inputs only.

Infrastructure owners retain bindings, routes, schedules, queues, DNS, Durable Objects and
database migrations. Provision the native `CF_VERSION_METADATA` binding separately before
qualification. The Alchemy stack declares it too, so that a later Alchemy deploy keeps it.
Do not create or change bindings during a release. After an approved ownership
transfer only Runway through Llavero may upload versions and change traffic. Require separate
clearance for each operation, staging first. Verify the serving deployment and 100% traffic
before and after fresh `GET /health` samples. Both the version UUID in `x-runway-version`
and a successful DB result are necessary. A missing header leaves version identity unknown.

### GMACKO domain compatibility

Production clients reach the API at `https://relay.blder.bot`. Keep `relay.gmac.io` on the
same Worker. Its HTTPS origin remains the token issuer, OAuth resource and callback origin.
Changing it also changes the encryption context of saved Portal grants. DPoP proofs cover the
actual request URL. The token cache stays separate for each transport. Keep the existing
receipt target URL for evidence issued against that target.

During migration each managed production tunnel serves its exact `prod-<digest>` label on
both `gmacko.com` and `blder.bot`, followed by the 404 rule. Neither zone needs a new wildcard.
Keep the original managed zone for the relay edge. Preserve the public
`RELAY_BLDER_TUNNEL_ZONE_ID` binding and DNS read and write access to both zones on the
relay token. New production Cloudflare tunnels then use `blder.bot` as their primary name.
Ingress and DNS alone do not change discovery. The managed DNS binding, allocation hostname
and zone-specific record ID must agree with the linked HTTP and WebSocket URLs. A partial
switch can strand an environment or direct repairs to the wrong zone. Keep the original
records while old clients still use them. Recheck both CNAME targets against the tunnel ID
after tunnel replacement, and remove both records when retiring a migrated tunnel.
This applies to Cloudflare tunnels only. The separate relay edge route has its own lifecycle.

### Request telemetry

Off by default. The relay reports to Dataflare and KVWN only when these are bound to the Worker:

| Binding                      | Value                                                       |
| ---------------------------- | ----------------------------------------------------------- |
| `RELAY_DATAFLARE_TRACES_URL` | `https://<dataflare>/otlp/v1/traces`                        |
| `RELAY_DATAFLARE_KEY`        | Secret. Server key for the Dataflare `gmacko-relay` project |
| `RELAY_KVWN_DSN`             | Secret. DSN of a KVWN service in the `gmacko-relay` app     |

Dataflare gets one span per request with its method, declared route, status, duration and Worker
version. KVWN gets an event for each 500, crash or relay deadline. Neither gets real paths, query
strings, headers, bodies, error messages or user, device and environment IDs. Exports run after
the response and stop after three seconds. Queue and cron failures are not reported.
The Alchemy stack does not declare these bindings, so an Alchemy deploy removes the URL.

### Legacy admission and recovery

The issuer and runner reject `deploy`. No command in this checkout creates a permit. The
existing stack guard also requires a single-use permit containing the full
[release intent](./src/legacyRelayIntent.ts). Before allowing a mutation it persists that
intent and the predecessor outside the transient lock. Empty permits, existing receipts and
unresolved intents block admission. Never clear a lock or journal to retry an uncertain send.

On an independently commissioned observer, `preflight` and `retry` accept only a short-lived
Workers Metadata Read grant through the protected issuer. They cannot upload, sign or reissue
receipts. The observer checks the pinned account, Worker tag, both production domains and the
serving deployment. Both health responses must report the same version and a healthy database. For receipt recovery, an independent operator must reconcile provider history and
obtain the original changeset lookup, scoped preview and queued receipt reports from the
authorized receipt service. Preserve the originals. Compare the operation and deployment IDs,
release and reports in [ReceiptEvidence](../../scripts/gmacko-relay-release.ts) at
`~/.local/state/t3code/gmackonnect-relay.json` with the sibling `.intent` file using `retry`.
A match is observational only. The observer retains both files and never marks delivery.
Missing or conflicting evidence, legacy records without intent and a surviving lock need
independent reconciliation. Confirm signed delivery separately in Kanbanger.

## Deployment

For other deployments, use the Alchemy CLI (`vp run --filter t3code-relay deploy` is `alchemy deploy`
in this directory):

```sh
vp run --filter t3code-relay deploy
```

The stack provisions the Cloudflare Worker and queues, managed endpoint resources, database
connectivity, and relay tracing resources. Copy [`infra/relay/.env.example`](./.env.example) to
`infra/relay/.env` and fill in the deployment-specific values before deploying. Alchemy loads that
file from the relay directory. Runtime secrets include Clerk, APNs, and optional FCM credentials. Set
`APNS_ENABLED=false` for an Android-only development deployment without Apple credentials. Production adopts
the configured API and tunnel DNS zones as retained Cloudflare resources. Personal stages reference
the production-owned zones.

Secrets in the stack's Alchemy state are sealed with the KMS key from
[`infra/state-key`](../state-key/README.md), so deploying or reading them needs AWS credentials
allowed to use it: your AWS SSO session locally, and in CI the role named by each GitHub
environment's `ALCHEMY_STATE_ROLE_ARN` variable.

The `prod` Alchemy stage owns the retained PlanetScale database and is the shared hosted relay for
stable and nightly clients. Every other stage references that database and provisions an isolated
PlanetScale branch and runtime role for local development, so deploy `prod` before creating
developer stages:

```sh
vp run --filter t3code-relay deploy -- --stage prod
vp run --filter t3code-relay deploy -- --env-file .env.local
```

Alchemy defaults personal deployments to the `dev_$USER` stage. Relay custom domains apply the same
DNS-safe sanitization as Alchemy physical resource names, so `prod` uses
`relay.<RELAY_API_ZONE_NAME>` and `dev_julius` uses
`relay-dev-julius.<RELAY_API_ZONE_NAME>`. Managed environment endpoints are provisioned below
`RELAY_TUNNEL_ZONE_NAME`, which may be a different Cloudflare zone. Production tunnel hostnames use
`prod-<digest>.<RELAY_TUNNEL_ZONE_NAME>`; personal stages use
`<stage>-<digest>.<RELAY_TUNNEL_ZONE_NAME>`. `RELAY_DOMAIN` remains available as an explicit API
domain override.

The stack's `PublishClientConfig` action ([`src/clientConfig.ts`](./src/clientConfig.ts)) writes the
deployed relay URL and tracing configuration into the repository-root `.env`, so subsequent source
builds point at the relay that was just deployed without copying values manually. It runs only when
one of those outputs changed, and `T3CODE_RELAY_CLIENT_CONFIG_ENV` redirects it to another file.

### Shared Gmacko Portal rollout

The shared sign-in requires a matching `OIDC_AUDIENCE` and one of these `OIDC_ISSUER` values. It
alone decides which Portal and token server the relay uses, so stages can't be mixed. Any other
issuer turns the shared sign-in off.

| `OIDC_ISSUER`                         | Portal                                 |
| ------------------------------------- | -------------------------------------- |
| `https://id.gmac.io/api/auth`         | `https://mcp.gmac.io/mcp`              |
| `https://nathan-stg.gmac.io/api/auth` | `https://relay-portal-stg.gmac.io/mcp` |

Every reply on the Portal routes carries `x-runway-version`, as `/health` does, including refused
credentials and timeouts. A release check uses it to tell which Worker version answered.

Deploy the relay before updating hosts and mobile. With an external
`RELAY_DATABASE_URL`, apply the [portal migration](./migrations/postgres/20261219144244_portal_grants/migration.sql)
to that database before deploying the Worker. Alchemy handles the managed PlanetScale migrations.

Keep the stage's Alchemy `PortalGrantKey` and public HTTPS relay origin stable. Both are
needed to decrypt existing grants. Nathan redirects to `/v1/portal/callback` on that origin.
Verify with a test account that a newly linked host discovers the same cloud tools and that
unlinking it removes access while the original host keeps working.

#### Sign in to a staging relay

Only the mobile app can start this sign-in, and it accepts production alone. For the staging relay,
run this on a Mac with Chrome as the default browser. It has no option for an address, so it can't
reach production, and it never prints or saves a token.

```sh
node scripts/gmacko-relay-staging-sign-in.ts connect --client-id "$OIDC_AUDIENCE"
```

1. Sign in to staging Nathan as the test person.
2. On the Portal page, untick `portal:call` and `portal:manage`. Leave only `portal:read`, and allow it.
3. Copy the address of the "Return to T3 Code" link and paste it into the terminal within 2 minutes.

`status` and `disconnect` take the same option and sign in again first. `connect` and `status` fail
if the sign-in holds `portal:manage`. They can't see `portal:call`, so check that one yourself.

The relay's `OIDC_ALLOWED_SUBJECT` must be the test person's Nathan ID, so that nobody else can use it.

### Deployment CI

The relay is versioned separately from client releases. `.github/workflows/deploy-relay.yml` plans
the `prod` stage on every push to `main`; when Alchemy detects changes (or `force` is set on
`workflow_dispatch`), it deploys the persistent `staging` stage (using the un-gated `relay-staging`
GitHub environment) and runs `test:live` against it before deploying `prod`. Stable and nightly
release builds both resolve their static public config from the `production` GitHub environment.
Labeling a same-repository PR `relay:preview` deploys a `pr-<number>` stage, verifies it with
`test:live`, and the cleanup workflow tears it down; see
[`relay-preview.yml`](../../.github/workflows/relay-preview.yml). Developers can deploy personal
non-production stages locally with any stage name other than `prod`.

The repository must define these Actions variables shared by relay deployments:

- `CLOUDFLARE_ACCOUNT_ID`
- `PLANETSCALE_ORGANIZATION`
- `AXIOM_ORG_ID`

The repository must define these Actions secrets shared by relay deployments:

- `CLOUDFLARE_API_TOKEN`
- `PLANETSCALE_API_TOKEN_ID`
- `PLANETSCALE_API_TOKEN`
- `AXIOM_TOKEN`

The `production` GitHub environment must define these Actions variables:

- `ALCHEMY_STATE_ROLE_ARN`, the `production` role from `infra/state-key` (also set on
  `relay-staging`, `relay-preview` and `relay-preview-cleanup` with their own roles)
- `RELAY_API_ZONE_NAME`
- `RELAY_TUNNEL_ZONE_NAME`
- `RELAY_DOMAIN` if overriding the derived production relay domain
- `RELAY_ALERT_NOTIFIER_ID`, the Axiom notifier that relay alerts page. Without it the deployment
  creates no monitors or health dashboard. See
  [Relay alerts](../../docs/operations/05_relay-observability.md#alerts).
- `RELAY_WARNING_NOTIFIER_ID`, optional, the Axiom notifier for relay warnings
- `CLERK_PUBLISHABLE_KEY`
- `CLERK_JWT_AUDIENCE`
- `CLERK_JWT_TEMPLATE`
- `APNS_ENVIRONMENT`
- `APNS_TEAM_ID`
- `APNS_KEY_ID`
- `APNS_BUNDLE_ID`

The `production` GitHub environment must define these Actions secrets:

- `CLERK_SECRET_KEY`
- `APNS_PRIVATE_KEY`
- `FCM_SERVICE_ACCOUNT` when Android push is enabled
- `T3CHAT_LINK_SECRET`, optional, shared with T3 Chat's `T3CODE_LINK_SECRET`. Without it the
  T3 Chat account link is off. Local and preview stages can set `T3CHAT_URL` to point
  at another T3 Chat deployment; production uses `https://t3.chat`.

The account-scoped repository credentials are consumed by Alchemy while provisioning relay stages; they
are not bound into the relay Worker. The production deployment uses an Axiom personal access token,
so `AXIOM_ORG_ID` must accompany `AXIOM_TOKEN`. The release workflow reads the production relay's
derived public URL and Clerk publishable key from the same environment for downstream desktop, CLI,
and hosted web builds.

See:

- [T3 Connect setup](../../docs/operations/02_connect-setup.md) for Clerk keys, JWT templates, and sign-up restrictions.
- [Relay Observability](../../docs/operations/05_relay-observability.md) for deployment tracing and diagnostics.
- [T3 Connect architecture](../../docs/internals/06_t3-connect.md) for environment linking and trust boundaries.
