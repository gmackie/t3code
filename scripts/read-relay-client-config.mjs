#!/usr/bin/env node
// Writes the tracing settings the production relay published for clients as an env file.
// It only reads Alchemy's state store: `t3code-relay deploy` has no read mode and would deploy.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

const RELAY_DIRECTORY = NodeURL.fileURLToPath(new URL("../infra/relay", import.meta.url));
const READ_ARGUMENTS = [
  "exec",
  "alchemy",
  "state",
  "read",
  "T3CodeRelay/prod/PublishClientConfig",
  "--backend",
  "cloudflare",
  "--log-level",
  "error",
  "--no-input",
];
const FIELDS = {
  T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "clientTracingUrl",
  T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: "clientTracingDataset",
  T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "clientTracingToken",
};

const parse = (stdout) => {
  // The CLI prints credential progress before the JSON.
  const start = stdout.search(/^\{/mu);
  const input = JSON.parse(start === -1 ? "" : stdout.slice(start))?.input ?? {};
  return Object.entries(FIELDS).map(([name, field]) => {
    const value = input[field]?.__redacted__ ?? input[field];
    if (typeof value !== "string" || value === "" || /[\r\n]/u.test(value)) {
      throw new Error(`the published config has no usable ${field}`);
    }
    return [name, value];
  });
};

const target = process.argv[2];
if (!target) {
  console.error("Usage: node scripts/read-relay-client-config.mjs <env-file>");
  process.exit(2);
}
// Tracing is optional, so a release without it carries on with an empty file.
NodeFS.writeFileSync(target, "");
if (!process.env.CLOUDFLARE_ACCOUNT_ID || !process.env.CLOUDFLARE_API_TOKEN) {
  console.log("Cloudflare is not configured; client tracing stays off.");
  process.exit(0);
}
const result = NodeChildProcess.spawnSync("pnpm", READ_ARGUMENTS, {
  cwd: RELAY_DIRECTORY,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "inherit"],
  timeout: 120_000,
});
try {
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`alchemy state read exited with ${result.status}`);
  const entries = parse(result.stdout);
  console.log(`::add-mask::${entries.at(-1)[1]}`);
  NodeFS.appendFileSync(target, entries.map(([name, value]) => `${name}=${value}\n`).join(""));
} catch (error) {
  // Parse errors can quote the state, which holds the token.
  const reason = error instanceof SyntaxError ? "the state was not JSON" : error.message;
  console.log(`::warning::client tracing stays off: ${reason}`);
}
