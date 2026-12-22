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
vp test run src/environments/EnvironmentLinker.test.ts
```

Before considering a change complete, run the repository-wide checks from the root:

```sh
vp run check
```

Backend changes should include tests. Prefer testing the real business logic with external
dependencies represented at their boundary rather than mocking internal behavior.

## GMACKO production API

Use the protected release host for `relay.gmac.io`. The current stack refuses direct production
Alchemy writes, including forced updates and `--include Api`. Run
`alchemy plan --stage prod --include Api` for a read-only preview. An older checkout or another uploader with Workers
write access can bypass the stack guard. Only Cloudflare permissions can restrict those writers.

### Release host

Keep two non-login identities with private homes and a root-owned runtime. Neither identity
may change the issuer, dependencies, launcher, checkout or the checkout's Git metadata.

- `_t3issuer` runs a separately installed copy of
  [the issuer](../../scripts/gmacko-relay-issuer.ts). Give it a dedicated Cloudflare MCP OAuth
  registration for account token management (`account-api-tokens.write`). This is a privileged
  grant. Keep the registration and refresh credentials out of the runner, interactive MCP
  profiles, build jobs and repositories. Use a private `MCP_REMOTE_CONFIG_DIR` and a distinct
  loopback callback port. Pin the MCP client and configure `/etc/t3-relay/relay-mcp.json` with
  `"imports": []` and only `cloudflare-api` pointing to `https://mcp.cloudflare.com/mcp`.
  Set `CLOUDFLARE_ACCOUNT_ID` and `GMACKO_RELAY_WORKER_ID` from the verified account and
  immutable Worker tag. Changing these pins requires review.
- `_t3relay` runs [the release command](../../scripts/gmacko-relay-release.ts) from a clean
  full-history clone of the published `custom-local` tip. Provide read-only Git access, Forge
  access for receipt lookup and backfill, production settings including
  `RELAY_DOMAIN=relay.gmac.io`, and access to the pinned Alchemy state store. Install only the
  state store entry in `~/.alchemy/profiles/default/state-stores/cloudflare.json`. Keep personal
  Cloudflare profiles and SSH agents off the runner. Give it writable private staging and
  receipt storage under `~/.local/state/t3code`.
- Permit the issuer to run only `/usr/local/lib/t3-relay/bin/run-release` as `_t3relay` with
  exactly one of `preflight`, `deploy` or `retry`. The root-owned launcher clears the environment,
  pins HOME, PATH, Node, the production settings file and the release script, and forwards
  standard input. Disable environment overrides, shell access and input logging for this pipe.
  Run the issuer from a similarly fixed launcher outside the checkout.

Install the [host files](./release-host) as root. Put the two launchers in
`/usr/local/lib/t3-relay/bin` alongside the pinned Node, Forge and mcporter executables,
and install the JSON files in `/etc/t3-relay` for the issuer only. Use mcporter 0.7.3
and mcp-remote 0.16.0. Bundle the reviewed issuer separately as
`/usr/local/lib/t3-relay/issuer.mjs`. Validate the sudoers fragment with `visudo`.
Use `/var/db/t3-relay/{issuer,runner}` for the homes with private temporary directories.
Restrict `target.env` to the issuer and `production.env` and `gitconfig` to the runner in
`/etc/t3-relay`. Trust only `/usr/local/lib/t3-relay/checkout` as Git's safe directory.
After installing the checkout and settings, create the root-owned marker
`/etc/t3-relay/ready`. Remove it to suspend new runner invocations.

The state store needs a newer Alchemy than the workspace CLI. Prepare these dependencies
separately and install them read-only at the runner's `~/.local/share/t3code/relay-alchemy`.

```sh
npm install --prefix "$HOME/.local/share/t3code/relay-alchemy" --no-save \
  alchemy@2.0.0-beta.88 @alchemy.run/axiom@2.0.0-beta.88 \
  @alchemy.run/cloudflare@2.0.0-beta.88 @alchemy.run/drizzle@2.0.0-beta.88 \
  @alchemy.run/planetscale@2.0.0-beta.88 @distilled.cloud/cloudflare@1.0.0-rc.23
```

### Release and recovery

1. From a private session on the release host, run `/usr/local/lib/t3-relay/bin/issue login`
   as the issuer and complete Cloudflare consent on that host. Keep login output private.
   Use the same launcher for the following commands. Run `audit` to verify that Cloudflare offers both required permission
   groups. It creates no token. Then run `preflight` to test the actual grant, production
   source, state, serving version and ForgeGraph receipt preview without uploading a Worker.
2. For `deploy`, pipe only the repository's deployment reporting token from the secret manager
   to the issuer on standard input. Each preflight and deployment requests at most one hour
   of Individual Workers Editor access to the relay plus account-wide Workers Metadata
   Read-Only. The issuer reads back the policy before passing the temporary credential to
   the runner. The runner checks its identity and gives only Alchemy the scoped Cloudflare
   credential in its environment. A single-use permit authorizes the staged stack.
3. The runner verifies the serving version and live health, records the upload in ForgeGraph,
   then requests signed receipts for affected merges. To finish pending receipts, pipe the
   reporting token to the issuer's `retry` on the same host. Retry requests metadata access
   only and never deploys. Check `kanbanger issue rules list <issue>` for delivery of each
   queued `production.healthy` event. The standalone `node scripts/gmacko-relay-release.ts check`
   remains a read-only preview for an already configured operator.
4. The issuer revokes the temporary token on exit. If issuance or cleanup is uncertain, check
   the reported token name in Cloudflare MCP and confirm revocation or expiry before retrying.
   Never put a credential in arguments, logs, the repository or a receipt.

Before retiring an existing writer, verify every other workload using it can still deploy
with its replacement. Audit activity alone cannot prove the scope of a grant. Preserve
administrator recovery and independently verify that routine credentials can no longer
edit the relay before declaring the cutover complete.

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

The shared sign-in requires `OIDC_ISSUER=https://id.gmac.io/api/auth` and a matching
`OIDC_AUDIENCE`. Deploy the relay before updating hosts and mobile. With an external
`RELAY_DATABASE_URL`, apply the [portal migration](./migrations/postgres/20261219144244_portal_grants/migration.sql)
to that database before deploying the Worker. Alchemy handles the managed PlanetScale migrations.

Keep the stage's Alchemy `PortalGrantKey` and public HTTPS relay origin stable. Both are
needed to decrypt existing grants. Nathan redirects to `/v1/portal/callback` on that origin.
Verify with a test account that a newly linked host discovers the same cloud tools and that
unlinking it removes access while the original host keeps working.

### Deployment CI

The relay is versioned separately from client releases. `.github/workflows/deploy-relay.yml` deploys
the shared Alchemy `prod` stage on every push to `main`. Stable and nightly release builds both
resolve their static public config from the same
`production` GitHub environment. Labeling a same-repository PR `relay:preview` deploys a `pr-<number>`
stage, and the cleanup workflow tears it down; see
[`relay-preview.yml`](../../.github/workflows/relay-preview.yml). Developers can
deploy personal non-production stages locally with any stage name other than `prod`.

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
