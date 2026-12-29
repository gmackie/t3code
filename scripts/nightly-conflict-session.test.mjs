import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import {
  launchArguments,
  runCli,
  startConflictSession,
  startConflictSessionWithRetry,
} from "./nightly-conflict-session.mjs";

const input = {
  cli: "/bin/t3",
  projectId: "project-t3",
  laneSha: "a".repeat(40),
  upstreamSha: "b".repeat(40),
  files: ["pnpm-lock.yaml", "apps/server/src/cli/pair.ts"],
  runUrl: "https://forge.example/actions/runs/1",
};
const { title } = launchArguments(input);

/** A CLI whose thread list is `threads` and whose starts add to it. */
const fakeCli = (threads = []) => {
  const starts = [];
  const run = async (_cli, args, message) => {
    if (args[1] === "list") return threads;
    starts.push({ args, message });
    const thread = { threadId: `thread-${starts.length}`, title, status: "running" };
    threads.push(thread);
    return thread;
  };
  return { run, starts };
};

NodeTest.test("the session is isolated from the lane and keeps its permission mode", () => {
  const { args, message } = launchArguments(input);
  const flag = (name) => args[args.indexOf(name) + 1];
  NodeAssert.equal(flag("--mode"), "auto");
  NodeAssert.equal(flag("--worktree"), "forgejo/custom-local");
  NodeAssert.ok(args.includes("--from-origin"));
  for (const value of [input.laneSha, input.upstreamSha, input.runUrl, ...input.files])
    NodeAssert.ok(message.includes(value));
});

NodeTest.test("a rerun returns the session already on the same commits", async () => {
  const cli = fakeCli();
  const first = await startConflictSession(input, cli.run);
  const rerun = await startConflictSession({ ...input, runUrl: "rerun" }, cli.run);
  NodeAssert.equal(rerun.threadId, first.threadId);
  NodeAssert.equal(cli.starts.length, 1);
  await startConflictSession({ ...input, laneSha: "c".repeat(40) }, cli.run);
  await startConflictSession({ ...input, upstreamSha: "c".repeat(40) }, cli.run);
  NodeAssert.equal(cli.starts.length, 3);
});

NodeTest.test("a session that failed does not block another try", async () => {
  const cli = fakeCli([{ threadId: "old", title, status: "failed" }]);
  NodeAssert.equal((await startConflictSession(input, cli.run)).threadId, "thread-1");
});

NodeTest.test("a lost confirmation does not start a second session", async () => {
  const cli = fakeCli();
  let lost = false;
  const result = await startConflictSessionWithRetry(input, {
    sleep: async () => {},
    run: async (...call) => {
      const reply = await cli.run(...call);
      if (call[1][1] === "start" && !lost) {
        lost = true;
        throw new Error("connection dropped");
      }
      return reply;
    },
  });
  NodeAssert.equal(result.threadId, "thread-1");
  NodeAssert.equal(cli.starts.length, 1);
});

NodeTest.test("a launch that keeps failing or confirms no thread is an error", async () => {
  await NodeAssert.rejects(
    startConflictSessionWithRetry(input, {
      sleep: async () => {},
      run: async () => {
        throw new Error("no server is running");
      },
    }),
    /no server is running/,
  );
  await NodeAssert.rejects(
    startConflictSession(input, async (_cli, args) => (args[1] === "list" ? [] : {})),
    /did not confirm a thread/,
  );
});

NodeTest.test("the CLI gets the message on stdin and none of the job's tokens", async () => {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-conflict-cli-"));
  const cli = NodePath.join(directory, "t3");
  process.env.GITHUB_TOKEN = "job-token";
  try {
    await NodeFSP.writeFile(
      cli,
      `#!${process.execPath}\nlet message = "";\nprocess.stdin.on("data", (chunk) => (message += chunk)).on("end", () => console.log(JSON.stringify({ message, token: process.env.GITHUB_TOKEN ?? null })));\n`,
      { mode: 0o755 },
    );
    NodeAssert.deepEqual(await runCli(cli, ["thread", "start"], "resolve it"), {
      message: "resolve it",
      token: null,
    });
    await NodeFSP.writeFile(cli, "#!/bin/sh\necho 'Unrecognized flag: --mode' >&2\nexit 1\n");
    await NodeAssert.rejects(runCli(cli, ["thread", "start"]), /Unrecognized flag: --mode/);
  } finally {
    delete process.env.GITHUB_TOKEN;
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
});
