import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";

export function launchArguments({ projectId, laneSha, upstreamSha, files, runUrl }) {
  // Names both commits: a rerun finds its session by this title.
  const title = `Resolve nightly upstream conflict ${upstreamSha.slice(0, 8)} into ${laneSha.slice(0, 8)}`;
  return {
    title,
    args: [
      "thread",
      "start",
      projectId,
      "-",
      "--json",
      "--title",
      title,
      "--provider",
      "codex",
      "--model",
      "gpt-6.1-sol",
      "--mode",
      "auto",
      "--worktree",
      "forgejo/custom-local",
      "--from-origin",
    ],
    message: [
      "Resolve the T3 Code nightly upstream merge conflict on gmacko-mini.",
      `Repository: gmackie/t3code. Target branch: custom-local. Lane SHA: ${laneSha}. Upstream main SHA: ${upstreamSha}.`,
      `CI run: ${runUrl}`,
      `Conflicted files: ${JSON.stringify(files)}`,
      "This session runs unattended; nobody can answer credential or approval prompts, so never wait on one. Track the work in Kanbanger (search for an open issue titled `Sync custom-local with upstream main <short upstream SHA>` before creating one) when the `kanbanger` CLI works here. If it is unavailable, do not stop: proceed and state in the PR body that the Kanbanger issue still needs linking.",
      "Fetch the current lane and upstream; resolve the merge in this isolated worktree, preserving lane features and upstream behavior. Do not use blanket ours/theirs resolution. Re-key colliding upstream migrations above the lane's ids, keeping their names. Regenerate the lockfile with pnpm. Run focused checks on the conflicted areas, not repo-wide ones.",
      "Open or update a PR to custom-local (FG_APP=t3code forge pr create), link it to the issue when there is one and to this T3 thread, and handle CI findings. Automatically approve (forge pr approve) only when all required checks pass on the exact head. Merge (forge pr merge) only when no GMACKO Nightly release run is active. After merge, find and follow the GMACKO Nightly run for the merge SHA through Verify nightly delivery. The PR watch ends at merge and does not track the release. Use the workflow job logs if the ForgeGraph summary is stale. A published GitHub prerelease or a successful Xcode upload alone is insufficient: require the delivery receipt, which confirms desktop and CLI assets and the matching build is ready for internal TestFlight testing. Diagnose failed release jobs and recover or retry when safe. Keep this session working until delivery is verified or a concrete blocker prevents unattended recovery. Report the PR URL, head SHA, check state, merge SHA, nightly run and release URLs, TestFlight build number and state, and any blockers.",
    ].join("\n\n"),
  };
}

// Runs the T3 CLI on this machine and returns its JSON output. The CLI signs in to the running
// server as the machine's owner for one command, so CI holds no credential that can expire.
export function runCli(cli, args, input = "") {
  return new Promise((resolve, reject) => {
    // The job's environment holds Git and GitHub tokens; the CLI needs none of them.
    const { HOME, PATH, TMPDIR } = process.env;
    const child = NodeChildProcess.execFile(
      cli,
      args,
      { env: { HOME, PATH, TMPDIR }, maxBuffer: 64 * 1024 * 1024, timeout: 180_000 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.trim().slice(-2_000) || error.message;
          reject(new Error(`t3 ${args.slice(0, 2).join(" ")} failed: ${detail}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error(`t3 ${args.slice(0, 2).join(" ")} did not print JSON`));
        }
      },
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

const ENDED_WITHOUT_RESULT = new Set(["failed", "cancelled", "interrupted"]);

// A rerun for the same commits returns the session that is already on them.
export async function startConflictSession({ cli, ...input }, run = runCli) {
  const { args, message, title } = launchArguments(input);
  const threads = await run(cli, ["thread", "list", "--project", input.projectId, "--json"]);
  const existing = threads.find(
    (thread) => thread.title === title && !ENDED_WITHOUT_RESULT.has(thread.status),
  );
  const session = existing ?? (await run(cli, args, message));
  if (!session?.threadId) throw new Error("T3 did not confirm a thread");
  return { threadId: session.threadId, link: session.link };
}

// The desktop app restarts to update, so a failed command is worth repeating. Each attempt
// lists threads again and finds a session whose confirmation was lost.
export async function startConflictSessionWithRetry(
  input,
  {
    run = runCli,
    attempts = 4,
    delayMs = 30_000,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await startConflictSession(input, run);
    } catch (error) {
      if (attempt >= attempts) throw error;
      console.error(`${error.message}; retrying (${attempt}/${attempts - 1})`);
      await sleep(delayMs);
    }
  }
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  try {
    const required = (name) => {
      const value = process.env[name];
      if (!value) throw new Error(`${name} is required for conflict handoff`);
      return value;
    };
    const result = await startConflictSessionWithRetry({
      cli: required("T3_CONFLICT_CLI"),
      projectId: required("T3_CONFLICT_PROJECT_ID"),
      laneSha: required("CONFLICT_LANE_SHA"),
      upstreamSha: required("CONFLICT_UPSTREAM_SHA"),
      runUrl: required("CONFLICT_RUN_URL"),
      files: (await NodeFSP.readFile(required("CONFLICT_FILES_PATH"), "utf8"))
        .split("\0")
        .filter(Boolean),
    });
    console.log(`Conflict resolution session: ${result.link ?? result.threadId}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Conflict handoff failed");
    process.exitCode = 1;
  }
}
