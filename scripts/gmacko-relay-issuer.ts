#!/usr/bin/env node
// Install separately from the deployment checkout. Only the issuer can use
// Cloudflare MCP. The checkout and Alchemy execute as a different OS user.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Argument, Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { Details, refuse, releasePolicy, validateGrant } from "./gmacko-relay-access.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const Created = Schema.Struct({
  id: Details.fields.id,
  value: Schema.NullOr(Schema.String),
});
const Checked = Schema.Struct({ ok: Schema.Literal(true) });

const mcp = Effect.fn("relay.cloudflareMcp")(function* <S extends Schema.Codec<unknown, unknown>>(
  accountId: string,
  body: string,
  schema: S,
  error: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const home = yield* HostProcess.HomeDirectory;
  const args = yield* encode({
    account_id: accountId,
    code: `async () => {
    const base = "/accounts/" + accountId + "/tokens";
    try { ${body} } catch { return {ok:false} }
  }`,
  });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(
          "mcporter",
          [
            "--config",
            "/etc/t3-relay/relay-mcp.json",
            "call",
            "cloudflare-api.execute",
            "--args",
            args,
            "--output",
            "json",
          ],
          { cwd: home, stdin: "ignore", stderr: "ignore" },
        ),
      );
      const [text, status] = yield* Effect.all(
        [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
        { concurrency: "unbounded" },
      );
      if (status !== 0) return yield* refuse(error);
      return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(text);
    }),
  ).pipe(
    Effect.timeout("60 seconds"),
    Effect.mapError(() => refuse(error)),
  );
});

// Register cleanup as soon as an ID exists. Even a malformed token value can
// represent an active grant that has to be revoked.
export const acquireRelayToken = Effect.fn("relay.acquireRelayToken")(function* <E, R, E2, R2>(
  create: Effect.Effect<typeof Created.Type, E, R>,
  revoke: (id: string) => Effect.Effect<unknown, E2, R2>,
) {
  const token = yield* Effect.acquireRelease(create, ({ id }) => revoke(id).pipe(Effect.orDie));
  if (!token.value || /\s/.test(token.value))
    return yield* refuse("Cloudflare MCP returned no usable release token");
  return { id: token.id, value: Redacted.make(token.value) };
});

const modes = ["audit", "preflight", "deploy", "retry"] as const;
const issue = Effect.fn("relay.issue")(function* (mode: (typeof modes)[number]) {
  const accountId = yield* Config.NonEmptyString("CLOUDFLARE_ACCOUNT_ID");
  const workerId = yield* Config.NonEmptyString("GMACKO_RELAY_WORKER_ID");
  const policy = yield* releasePolicy(accountId, workerId, mode === "retry");
  const groups = yield* encode(policy.policies.map((p) => p.permission_groups[0].id));
  yield* mcp(
    accountId,
    `
    const list = await cloudflare.request({method:"GET",path:base+"/permission_groups"});
    return {ok:list.success && ${groups}.every(id => list.result.some(g => g.id === id && g.is_selectable === true))};
  `,
    Checked,
    "Cloudflare MCP cannot authorize the required relay permissions. Check the issuer grant.",
  );
  if (mode === "audit")
    return yield* Console.log("Both release permission groups are selectable. No token issued.");

  const stdio = yield* Stdio.Stdio;
  const needsReporting = mode === "deploy" || mode === "retry";
  const reporting =
    needsReporting && !(yield* stdio.stdinIsTerminal)
      ? (yield* stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)).trim()
      : "";
  if (needsReporting && !/^[^\s{}]+$/.test(reporting))
    return yield* refuse("Pipe only the deployment reporting token on stdin");

  const body = yield* encode(policy);
  const token = yield* acquireRelayToken(
    mcp(
      accountId,
      `
      const issued = await cloudflare.request({method:"POST",path:base,body:${body}});
      return {id:issued.result.id,value:issued.success === true && typeof issued.result.value === 'string' ? issued.result.value : null};
    `,
      Created,
      `Cloudflare MCP issuance uncertain. Reconcile ${policy.name} before retrying.`,
    ),
    (id) =>
      mcp(
        accountId,
        `
      const revoked = await cloudflare.request({method:"DELETE",path:base+"/${id}"});
      return {ok:revoked.success && revoked.result.id === "${id}"};
    `,
        Checked,
        `Could not verify revocation of ${policy.name}. Reconcile in Cloudflare MCP.`,
      ),
  );
  const details = yield* mcp(
    accountId,
    `
    const result = await cloudflare.request({method:"GET",path:base+"/${token.id}"});
    return result.success === true ? result.result : null;
  `,
    Details,
    "Cannot verify the issued Cloudflare policy",
  );
  yield* validateGrant(details, token.id, accountId, workerId, mode === "retry");

  const input = yield* encode({
    writer: Redacted.value(token.value),
    details,
    ...(reporting ? { reporting } : {}),
  }).pipe(
    Effect.mapError(() => refuse("Cannot prepare release credentials")),
    Effect.map(Redacted.make),
  );
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const status = yield* spawner.exitCode(
    ChildProcess.make(
      "/usr/bin/sudo",
      ["-n", "-H", "-u", "_t3relay", "/usr/local/lib/t3-relay/bin/run-release", mode],
      {
        cwd: "/",
        env: { PATH: "/usr/bin:/bin" },
        extendEnv: false,
        stdin: Stream.make(new TextEncoder().encode(Redacted.value(input))),
        stdout: "inherit",
        stderr: "inherit",
      },
    ),
  );
  if (status !== 0) return yield* refuse("Protected release command failed");
});

const command = Command.make(
  "gmacko-relay-issuer",
  {
    mode: Argument.Literals("mode", modes),
  },
  ({ mode }) => Effect.scoped(issue(mode)),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, Digest.layerWebCrypto]),
    NodeRuntime.runMain,
  );
}
