import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";

// Check emitted application assets: source transpilation does not catch missing
// imports. Copy outside hidden worktrees, which oxlint otherwise skips.
const desktop = process.argv.includes("--desktop");
const source = desktop ? "apps/desktop/dist-electron" : "apps/web/dist/assets";
const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "gmacko-bundle-check-"));
try {
  await NodeFSP.cp(source, NodePath.join(directory, "assets"), { recursive: true });
  const config = NodePath.join(directory, "oxlint.json");
  await NodeFSP.writeFile(
    config,
    JSON.stringify({
      env: { browser: true, node: true, worker: true },
      // Guarded optional globals in React, ProseMirror and UMD dependencies.
      globals: Object.fromEntries(
        [
          "__DEV__",
          "__BUILD_DISABLE_RHC__",
          "__REACT_DEVTOOLS_GLOBAL_HOOK__",
          "__THREE_DEVTOOLS__",
          "define",
          "os",
          // Safari's DOMMatrix fallback in d3-interpolate, behind a typeof guard.
          "WebKitCSSMatrix",
          // @pierre/diffs' worker flag, read only behind a typeof guard.
          "__DIFFS_WORKER__",
          // Guarded compile-time flags in @sentry/core, @sentry/browser, and @sentry/electron.
          "__SENTRY_DEBUG__",
          "__SENTRY_TRACING__",
          "__SENTRY_BROWSER_BUNDLE__",
          "__SENTRY_CHANNEL_INJECTION__",
          "__SENTRY_RELEASE__",
          // xmlbuilder has a latent undefined `children` in insertBefore.
          // Its vendored desktop code is unrelated to application imports.
          ...(desktop ? ["children"] : []),
          // node-gyp-build reads this only when its Webpack runtime guard succeeds.
          ...(desktop ? ["__non_webpack_require__"] : []),
        ].map((name) => [name, "readonly"]),
      ),
      categories: { correctness: "off" },
      rules: { "no-undef": "error" },
      overrides: desktop
        ? []
        : [
            {
              // Loaded through audioWorklet.addModule, not the window or worker runtime.
              files: ["**/pcmWorklet-*.js"],
              env: { audioworklet: true },
            },
            // speech-rule-engine probes page configuration and its dynamically loaded XPath polyfill.
            { files: ["**/engine-*.js"], globals: { SREfeature: "readonly" } },
            { files: ["**/system-*.js"], globals: { wgxpath: "readonly" } },
            {
              // Clerk 6.50.1 embeds a broken numeric conversion in its unused Coinbase signer.
              // T3 uses this shell only for Clerk sign-in and passkeys.
              files: ["**/ElectronManagedAuthShell-*.js"],
              globals: { intToBuffer: "readonly" },
            },
          ],
    }),
  );
  const result = NodeChildProcess.spawnSync(
    "npx",
    [
      "--yes",
      "oxlint@1.85.0",
      "--config",
      config,
      // Mermaid's vendored diagram code ships latent bugs on
      // rarely run paths: layout-base and cytoscape-cose-bilkent read
      // undeclared names, and the C4 parser's generated lexer has a no-op `c;`.
      // They are not missing imports, which is what this gate guards.
      ...["cose-bilkent-*", "architectureDiagram-*", "c4Diagram-*"].flatMap((pattern) => [
        "--ignore-pattern",
        pattern,
      ]),
      NodePath.join(directory, "assets"),
    ],
    {
      cwd: directory,
      stdio: "inherit",
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Release bundle contains undefined references");
} finally {
  await NodeFSP.rm(directory, { recursive: true, force: true });
}
