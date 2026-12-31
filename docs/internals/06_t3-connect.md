# T3 Connect

[Setup](../operations/02_connect-setup.md) · [Environment authorization](04_environment-auth.md)

T3 Connect uses Clerk or a configured OIDC issuer for cloud identity. The relay manages environment links, bootstrap
credentials, and managed tunnel allocations. With the default Cloudflare provider, regular HTTP and WebSocket traffic goes directly from
clients to the environment's tunnel hostname. The opt-in T3 relay provider instead carries application
traffic through an edge Worker and a per-environment Durable Object.

The relay also forwards automation webhooks
([`HookForwarder.ts`](../../infra/relay/src/hooks/HookForwarder.ts)), which give senders a stable
URL while leaving token/signature verification to the environment and keeping bodies/tokens out of
traces. Opt-in offline holding stores raw webhook requests in a per-link Durable Object
([`HookInboxObject.ts`](../../infra/relay/src/hooks/HookInboxObject.ts)) rather than Queues or
Postgres because held requests need per-link ordering, retry timing, and larger payload limits.

## Trust boundaries

- **Shared portal access.** On the Nathan deployment, a separate, opt-in OAuth grant lets
  linked environments use cloud tools. Nathan rotates refresh tokens, so copying one to every
  machine would make them invalidate each other's sign-in. The relay holds the encrypted grant,
  serializes refreshes per account, and sees the arguments and results of shared cloud calls.
  Each discovery and call requires an active link for the host key and user. Calls bind to
  the grant version returned by discovery. No machine receives the shared tokens. A linked
  machine can read its connections' tools, turn one tool on or off, and turn a connection off
  or on with every reviewed tool the person has not paused. Changes to machines and grants, and
  routing work to peers, require the user's own bearer credential. The relay cannot tell
  whether the person approved a change. T3 Code on the machine asks them in the thread's app
  before turning a tool or connection on. This is a deliberate trade-off: whoever holds the host
  credential, including a Full Access agent that reads it from disk, can turn on a connection
  or reviewed tool without that prompt. Gatekeeper and Nathan still authorize every call.

- Bind [relay proofs](../../apps/server/src/cloud/CloudLink.ts) to the environment, linked user
  and operation. Check expiry and replay. Verify signed replies against nonce and client key.
  Only contact managed allocations, never follow redirects or accept caller-supplied origins.
- With `requireConnectDeviceApproval` enabled (off by default), new device keys need approval
  from a holder of `access:write`. Revoking a key invalidates its sessions and pending grants.
- [Outage renewal](../../apps/server/src/cloud/ConnectRenewal.ts) is allowed only within a day of
  relay approval. The host must independently confirm relay failure, a connected tunnel,
  the last unrevoked device session with its proof key and a live Clerk token from the same
  sign-in. Send the plain Clerk token only through the HTTPS tunnel, never via LAN.
- Direct pairing from Connect binds the code to the session key. Remove these routes on
  sign-out or account change. Keep the primary listener loopback. The [private listener](../../apps/server/src/environment/PrivateNetworkListener.ts)
  restricts Linux VMs to tailnet because private networks can include other tenants.

## Mint key rotation

Ship [manifest support](../../apps/server/src/cloud/CloudMintKeys.ts) first. Preserve every signed
generation for idle hosts. Publish both keys under the old signature, wait for adoption, switch
signing, then retire the old key with the new signature. Switching cuts off incompatible builds.
Never retire the last key a host can verify.

Once retirement is sent, sign for that host only with retained keys even if the response was lost.
New links must pin a trusted successor directly. Unknown keys during rollout need retryable errors,
including webhook retries with the same delivery ID. Held deliveries are signed again on send.

## Link lifetime

- Restart with `renewOnly`. Only explicit linking can restore a removed link. Refuse active ID
  reassignment to another key. Match removal to `linkedAt`. Revoke access before external teardown.
  Fence [cleanup](../../infra/relay/src/environments/ManagedEndpointProvider.ts) by allocation
  generation. Reclaim idle tunnels only for hosts that registered recovery.
- Normal CLI shutdown releases the tunnel but reserves the hostname. Preserve tunnels during
  updates and for client-installed links. Logout must leave the service installed.
- Host request codes identify machines only. Recheck verified email on decisions. Bind approval
  to the displayed host key and approving account even if the address moves. Consume before
  linking. Failure needs fresh approval. Rejection and expiry never refund network limits.
- Browser login starts at hosted `/connect` to preserve parameters. Headless and SSH sessions use
  the hosted out-of-band PKCE callback at `/connect/callback`. Keep that callback and the loopback
  callback allowed on the public CLI OAuth application, alongside session-template support.
- T3 Chat owns plan state. Failure keeps the default cap without disrupting existing slots.
