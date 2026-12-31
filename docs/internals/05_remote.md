# Remote environments

Verify environment identity before sending credentials. Routes and repository matches are hints.
Never downgrade HTTPS or fall back to loopback. Changing the route set revokes PR routing trust.
Reordering preserves it. Keep [identity repair state](../../apps/server/src/environment/ServerEnvironment.ts)
across competing initializers.

## Peer links

- [Peer calls](../../apps/server/src/peer/PeerLinks.ts) intersect `T3-Mode-Limit` with the target's grant.
  Namespace retry keys by caller because callers share one target session.
- Below Full access, preserve [linkOrigin](../../apps/server/src/mcp/linkOrigin.ts) through forks,
  children and spawns. Only same-origin threads may be changed. No project, settings, schedule
  or link changes. Skip setup and layout commands. Refuse launches requiring a layout.
  Even Full access needs [layout approval](04_environment-auth.md#non-standard-principals).
- Keep thread relay read-only. Only Full access can mint client pairing on the target.
  Enforce it there. Keep pairing human-triggered and check every delegated scope for new links.

## Route traps

- Hosted pairing keeps the secret in the fragment and strips it from history.
- Chromium ignores PAC for loopback. Remote previews need fixed SOCKS5, renderer-issued media
  tickets per connection and no direct fallback. Tunnel loopback only, never link-local.
  Both listeners must verify the local OS user on Linux and macOS. Windows lacks that check.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops only servers it launched.
  Negotiate capabilities across versions. See [updates](07_server-updates.md).

## Endpoint and machine identity

Tailscale remains an ordinary bearer target, with stable provider-specific endpoint keys (`tailscale-ip:`, `tailscale-magicdns:`). Advertised endpoints are hints; preserve a saved default by endpoint kind rather than a network-dependent URL. Never fall back unconditionally to loopback.

Machine glyph precedence is shared by web and mobile through `resolveEnvironmentMachineKind`: the server's `settings.environmentIcon` override, then startup-detected `environment.platform.machine`, then a generic server. Missing detection is a compatibility fallback, never a loading state.

Desktop's `localEnvironmentEnabled` setting disables local backend launch without deleting state. The renderer can still connect to saved paired, relay, or SSH environments because the bundled client loads independently of the backend.

The default Connect provider uses Cloudflare Tunnel. The opt-in T3 relay provider multiplexes traffic through an edge Worker and a per-environment Durable Object to the built-in host connector; its Worker is in the data path.
