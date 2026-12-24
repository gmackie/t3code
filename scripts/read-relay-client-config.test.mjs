import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const root = NodeURL.fileURLToPath(new URL("..", import.meta.url));
const published = (token) =>
  JSON.stringify({
    input: {
      clientTracingUrl: "https://example.invalid/traces",
      clientTracingDataset: "fixture-dataset",
      clientTracingToken: token,
    },
  });

// Every run uses a fake pnpm, so no test can reach a real account.
const run = (stdout, { exit = 0, configured = true } = {}) => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "relay-client-config-"));
  try {
    NodeFS.writeFileSync(NodePath.join(directory, "stdout"), stdout);
    NodeFS.writeFileSync(
      NodePath.join(directory, "pnpm"),
      `#!/bin/sh\necho "$@" > "${directory}/called"\ncat "${directory}/stdout"\nexit ${exit}\n`,
    );
    NodeFS.chmodSync(NodePath.join(directory, "pnpm"), 0o755);
    const target = NodePath.join(directory, "client.env");
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(root, "scripts/read-relay-client-config.mjs"), target],
      {
        encoding: "utf8",
        env: {
          PATH: `${directory}${NodePath.delimiter}/bin${NodePath.delimiter}/usr/bin`,
          ...(configured ? { CLOUDFLARE_ACCOUNT_ID: "fake", CLOUDFLARE_API_TOKEN: "fake" } : {}),
        },
      },
    );
    const called = NodePath.join(directory, "called");
    return {
      status: result.status,
      stdout: result.stdout,
      env: NodeFS.readFileSync(target, "utf8"),
      called: NodeFS.existsSync(called) ? NodeFS.readFileSync(called, "utf8").trim() : null,
    };
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
};

for (const [shape, token] of [
  ["plain", "fixture-token"],
  ["redacted", { __redacted__: "fixture-token" }],
]) {
  NodeTest.test(`reads the published config with a ${shape} token, and only reads`, () => {
    const result = run(`• Refreshing credentials\n${published(token)}`);
    NodeAssert.equal(result.status, 0);
    NodeAssert.equal(
      result.called,
      "exec alchemy state read T3CodeRelay/prod/PublishClientConfig --backend cloudflare --log-level error --no-input",
    );
    NodeAssert.equal(
      result.env,
      "T3CODE_RELAY_CLIENT_OTLP_TRACES_URL=https://example.invalid/traces\n" +
        "T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET=fixture-dataset\n" +
        "T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN=fixture-token\n",
    );
    NodeAssert.equal(result.stdout, "::add-mask::fixture-token\n");
  });
}

NodeTest.test("calls nothing without Cloudflare settings", () => {
  const result = run(published("fixture-token"), { configured: false });
  NodeAssert.deepEqual([result.status, result.called, result.env], [0, null, ""]);
});

NodeTest.test("leaves tracing off when the state is missing, broken or could inject a line", () => {
  for (const [stdout, options] of [
    ["", { exit: 1 }],
    ["{ fixture-token", {}],
    [published(""), {}],
    [published("fixture-token\nPATH=/tmp"), {}],
  ]) {
    const result = run(stdout, options);
    NodeAssert.deepEqual([result.status, result.env], [0, ""]);
    NodeAssert.match(result.stdout, /^::warning::client tracing stays off/u);
    NodeAssert.doesNotMatch(result.stdout, /fixture-token/u);
  }
});

NodeTest.test("no Forgejo workflow runs the relay's deploy script", () => {
  const workflows = NodePath.join(root, ".forgejo/workflows");
  for (const file of NodeFS.readdirSync(workflows)) {
    const source = NodeFS.readFileSync(NodePath.join(workflows, file), "utf8").replace(
      /\\\n\s*/gu,
      " ",
    );
    NodeAssert.doesNotMatch(source, /t3code-relay\s+deploy|alchemy\s+deploy/u, file);
  }
});
