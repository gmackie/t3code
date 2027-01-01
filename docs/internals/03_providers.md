# Providers

## Choose the integration shape

Generic [ACP](../user/providers-acp.md) follows the spec. No per-agent branches, private APIs or
vendor credential and history readers. Report violations upstream with a minimal transcript and
spec section. Fix misleading T3 permission claims here.

A dedicated driver needs explicit maintainer approval. Precedent grants no exception.
Reserve [ACP flavors](../../packages/provider-acp) for first-party extensions and native
[adapters](../../packages/provider-core/src/server/ProviderAdapter.ts) for non-ACP protocols.
Use `ProviderHost` instead of importing the server. Keep client exports browser and mobile safe.

## Review boundaries

- Isolate caches, sessions and credentials by instance. Strip unconfigured ambient credentials.
  Scope native IDs to session and thread. Route late updates by subagent. Never settle its parent.
- Pass the thread's authenticated T3 MCP server to the provider. Keep turns running if it's unreachable.
- [Shared processes](../../packages/provider-acp/src/server/SharedAcpProcess.ts) must isolate cwd,
  MCP credentials, cancellation and cleanup. Never put thread credentials in shared env.
  Give `agy` a private process for MCP commands because it keeps them alive past session close.
- Expose only permission modes the provider enforces natively. Never emulate a mode by
  auto-answering approvals. Fall back to Supervised if a saved mode disappears.
  Preserve native option IDs and always allow users to decline.
- Advertise only supported capabilities. Plan mode requires plan cards.
  Wait for advertised options. `Default` clears model selection.
- Keep probes passive. Never start MCP, hooks or login in background checks. Update only proven
  installer-owned binaries. Keep uploads outside the workspace.
- Gate Stop on the provider's turn-start signal. Settle pending tools, subagents and requests
  on every exit. Check pending work and listening servers before recycling a process.
- Report quota limits as `usage_limit` with the reset time when known. When the provider tells a
  short rate limit apart, keep the ordinary failure class and set `rateLimited` on the event.
- Bump `updatedAt` on every [manifest](../../apps/server/src/provider/model-manifest.json) edit.
  Replay real recordings through orchestration. Register every adapter in `adapterContract`.

## Pistache routing reads the provider instance, not its own settings

The Routing page and composer badge read a Pistache router through
[`PistacheSource`](../../apps/server/src/routing/PistacheSource.ts). It has no
settings of its own on purpose: the router's origin and key live on the OpenCode
provider instance `pistache`, because that instance is already what sends traffic
through the router, and a second copy would drift. The base URL comes from
`PISTACHE_BASE_URL` or, failing that, the `baseURL` inside the instance's
`OPENCODE_CONFIG_CONTENT` (both the 1.x `provider.*.options` and 2.x
`providers.*.settings` shapes), with the gateway's `/v1` stripped since the
management API sits at the origin. Without an instance, key, or URL the source
reports `configured: false` and never makes a request. Per-thread history is
filtered from the cached `/api/v1/snapshot` decisions rather than the router's
`/threads/{id}/history` endpoint, which only carries event titles; it is keyed by
the T3 thread id the OpenCode lineage plugin forwards as `x-pistache-thread-id`.
