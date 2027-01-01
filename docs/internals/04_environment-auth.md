# Environment authentication

[The environment](../../SECURITY.md) owns authorization. Neither a [relay](06_t3-connect.md)
login nor a socket handshake authorizes an RPC. Check each method in
[RpcAuthorization](../../apps/server/src/auth/RpcAuthorization.ts).

## Scoped sessions and delegation

- Exchange can only narrow grants. Ignore retired scopes, reject empty results before consuming
  a link and never expand stored grants on upgrade. Preserve legacy scopes alongside exact permissions.
- Issuing credentials requires `access:write` **and every delegated scope**, including guest reads.
  Revocation and Connect device approval need only `access:write`. Execution scopes already confer
  OS-user authority. Return raw credentials only on creation.
- Device keys group listings across environments but prove nothing about another host.
  Revoke only on confirmed hosts, covering all sessions bound to that key there.
- Invalid DPoP proofs never fall back to bearer. Keep RPC tickets proof-bound. Never put
  long-lived credentials in URLs. Only send upgrade headers on verified direct routes when
  pending connections can be cancelled on network change. Start ticket fallback concurrently
  until [headers have worked at that address](../../packages/client-runtime/src/connection/headerAddressStore.ts).
  A later ticket request must check a plain HTTP address again first. Only the connect that made
  a check may rely on it, [before the check expires](../../packages/client-runtime/src/connection/driver.ts)
  (`ATTEMPT_CHECK_TTL_MS`) and on the same network.
  Plain pairings renew in place. CLI and Connect sessions cannot self-renew.
- Saving or using a secret reference requires `providers:manage` in addition to the method grant.
  Hide the picker without it. Plain typed answers need only the method grant.
- Saving project scripts requires both `settings:write` and
  `orchestration:operate` on every path. Keep gate scripts out of MCP scheduling.

## Non-standard principals

- [Guest shares](../../apps/server/src/guest/GuestShareService.ts) never authorize sessions, RPC,
  sockets or MCP. Require the active share and a hostname still served by Connect.
  Closing, replacing or archiving invalidates every token.
- [Outside MCP](../../apps/server/src/auth/McpOAuth.ts) uses PKCE and stateless registration.
  Reject this audience outside `/mcp` except dedicated [peer routes](05_remote.md#peer-links).
  Declare [tool access](../../apps/server/src/mcp/McpToolAccess.ts) and enforce thread-only access
  in handlers. Workflows choose their own modes, so mutations and webhook paths require the
  highest mode allowed here. Narrower callers may read runs.
- Local MCP credentials belong to one current provider session. Worktrees share discovery files.
  Never write credentials, arguments or environment settings there.
- [Layout commands](../../apps/server/src/workspace/TaskFolders.ts) require human approval of
  exact text per project via a `terminal:operate` client. Recheck caller, policy, file and approval
  after waiting. Never run cleanup for a refused creation. Below Full access, agents get neither
  layout nor setup scripts. Missing threads and modes above the administrative ceiling fail closed.
- Below Full access keep Git hooks disabled throughout PR creation except for a human-approved
  push. Cover configured and file hooks, including known shim inputs. Recheck the digest immediately
  before push. Ask again on changes and fail on unreadable inputs. Isolate approved launchers outside
  checkouts and verify executability where supported. Approval covers named inputs only.
- [Elicitation](../../apps/server/src/mcp/McpClientInput.ts) can restart a sessionless tool.
  Consume the reply before side effects. Decline or cancellation always stops the push.
  Where the app asks the person, require their recorded one-use answer for that exact request
  and state. Never accept an adapter's substitute. Without elicitation keep hooks off.

### Relay machine enrollment

[RelayEnrollment](../../apps/server/src/relayEnrollment/RelayEnrollment.ts) is the machine's side of
Gatekeeper's relay enrollment. The machine asks with its own key; a person approves in Gatekeeper.
It is off unless `T3CODE_RELAY_ENROLLMENT` holds a reviewed profile, which names staging (the
default) or production.

- **Production can only be read.** Each installation is one row in
  [relaySites](../../apps/server/src/relayEnrollment/relaySites.ts), with its addresses and the
  calls T3 can build for it. Production's row has no write, so there is nothing to sign, whatever the
  key, setting or approval. Don't replace this with a check that a better key could pass.
- **The private key lives only in the operating system's credential store.** There is no file
  fallback, because a file in the secrets folder is readable by every program running as the user
  and copied by backups. Linux uses Secret Service through `secret-tool` and never
  `@napi-rs/keyring`, which silently falls back to the kernel keyring. A reboot empties that, and a
  machine without its key cannot revoke itself. A headless Linux host therefore cannot enroll. The
  store does not protect the key from other code running as the same user on the same runtime: a
  Full Access agent can read it.
- **Only [MachineKeys](../../apps/server/src/relayEnrollment/MachineKeys.ts) touches a private key,
  and it signs instead of returning one.** The contract also allows P-256 keys, which a Mac's Secure
  Enclave can hold but never export. Code that asked for the key itself would rule that out.
- **A key that can be copied gets no write tool, with one exception.** Until keys live in the Mac's
  Secure Enclave, T3 enrolls with and signs only the two read tools, and Windows and Linux stay
  read-only until they have an equivalent. On 2026-12-23 the owner let **one machine request staging
  releases** with today's key. The reviewed setting must hold that machine's own ID
  (`stagingWritesMachineId`), the approval lasts 7 days at most, and only `relay_release_request` and
  `relay_release_reconcile` are covered. It is acceptable because a request only opens a review, which
  a person decides in Gmacko. Don't widen it: a production write needs the Secure Enclave and its own
  decision. Add a tool to the read list only when it changes nothing. Writes need no Touch ID or
  passkey in T3.
- **Failures carry a reason and no `cause`.** This departs from the
  [error rules](./02_effect-services.md#errors) on purpose. The underlying failure may have handled
  the key or a signed message, and causes reach logs and traces.
- **Acting needs `access:write`, and agents get no tool.** Enrolling is a person's decision about
  what the machine may do. Reading the state needs `access:read` and never signs or sends anything.
- **Only a person says a key is lost.** T3 sends `lostKey` when someone chooses to replace a missing
  key, never on its own. A stolen key looks the same to the machine, and then a person should revoke
  it in Gatekeeper first.
- **A late message is not a refusal.** Gatekeeper refuses both with a 403 and marks lateness with
  `reason: "time"`. Treating it as final could delete a key that a person has just approved.
- **T3 signs only what it built itself.** [RelayCalls](../../apps/server/src/relayEnrollment/RelayCalls.ts)
  makes each request from T3's own pinned tools, the values saved at enrollment and the reviewed
  policy revision. Nothing the Portal returns is signed. Gatekeeper rebuilds the same bytes, so
  key order in [relayRequest](../../apps/server/src/relayEnrollment/relayRequest.ts) is part of the
  contract.
- **Signed calls never use the shared MCP pool.** The pool puts headers on a whole connection and
  resends after a 401. [RelayPortal](../../apps/server/src/relayEnrollment/RelayPortal.ts) opens a
  connection for one call and lets its two signatures leave once. They are redacted until then,
  because spans keep what a function returns.
- **A machine enrolls and signs only through its own Portal connection.** The shared one signs in
  as a different client and has no field for a signature.
- **A person confirms every write, and the server sends what they saw.** `prepare` holds the call
  and `confirm` takes only its ID. An agent's write waits for the person's answer in the app. This
  guards against a misled agent, not a hostile one: a Full Access agent can issue itself a session.
- **A sent write is recorded before it leaves.** If its reply is lost it stays unknown and blocked.
  T3 says "Runway reports that nothing was requested" only after a status read that Runway observed
  later than the write's signature expired, with no decision and nothing started. Runway saves a
  request only while its signature is valid by Runway's clock, so this machine's clock must never
  decide it.
- **Rollback and `relay_call_status` share one switch,** `RollbackEnabled`. It is code, not a
  setting, and it is off. A lost rollback has no operation ID, so T3 can find it only by the ID of
  its own signature. It saves that ID before sending any write.
- **The version a rollback restores comes through the Portal,** which could show a false one. T3
  shows a person both IDs and never calls them checked. The decision is made in Gmacko.
- **A refusal reported by the Portal settles nothing for a write.** The Portal could still deliver a
  copy until the signature expires. Only a read may report it as refused.
- **Only `enroll` is ever resent.** Its exact message is saved before it is sent, since the
  confirmation code is a digest of it. Every other retry signs a new message.

### Desktop frontend selection

Only the [native picker](../../apps/desktop/src/window/DesktopFrontendPicker.ts) may grant bridge access
to a new source. Pin a canonical folder or origin plus worktree key. A port can change hands.
[Verify fresh proofs](../../apps/desktop/src/electron/FrontendServer.ts) for connections and assets.
Keep signing keys outside the served tree. The renderer may restore the bundled frontend.

### Reusable dev credential

The [dev token](../operations/00_development.md#reusable-dev-credential) grants admin access on
web dev servers only. Keep signing and revocation independent per host. Never fall back to it
after another credential fails.

## The environment is the filesystem boundary

`filesystem:read` covers the OS user's readable files. [Writes](../../apps/server/src/workspace/WorkspaceFileSystem.ts)
must stay under the workspace root after resolving symlinks.

[Signed assets](../../apps/server/src/assets/AssetAccess.ts) remain valid until expiry after revocation.
Recheck canonical file identity on serve. Only workspace HTML may load additional files beneath
its folder. Exclude hidden paths and links escaping the folder.
