// oxlint-disable effecttsgo/node-builtin-import -- Exercises the release checker against emitted assets.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { buildSync } from "esbuild";
import { expect, it } from "vite-plus/test";

const checker = NodeURL.fileURLToPath(new URL("./gmacko-bundle-check.mjs", import.meta.url));
const worklet = NodeURL.fileURLToPath(
  new URL("../apps/web/src/speech/pcmWorklet.ts", import.meta.url),
);

function checkWorklet(filename: string, suffix = "") {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-bundle-test-"));
  try {
    const assets = NodePath.join(directory, "apps/web/dist/assets");
    NodeFS.mkdirSync(assets, { recursive: true });
    const output = NodePath.join(assets, filename);
    buildSync({
      entryPoints: [worklet],
      outfile: output,
      bundle: true,
      minify: true,
      format: "iife",
    });
    NodeFS.appendFileSync(output, suffix);
    return NodeChildProcess.spawnSync(process.execPath, [checker], {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, GITHUB_ACTIONS: "true" },
    });
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
}

it("accepts the emitted PCM capture worklet in its native runtime", () => {
  const result = checkWorklet("pcmWorklet-fixture.js");
  expect(result.status, result.stdout + result.stderr).toBe(0);
});

it("still rejects a missing application import inside the worklet", () => {
  const result = checkWorklet("pcmWorklet-fixture.js", "\nmissingWorkletImport();\n");
  expect(result.status).not.toBe(0);
  expect(result.stdout + result.stderr).toContain("missingWorkletImport");
});

it("does not allow AudioWorklet globals in ordinary application chunks", () => {
  const result = checkWorklet("application-fixture.js");
  expect(result.status).not.toBe(0);
  expect(result.stdout + result.stderr).toContain("AudioWorkletProcessor");
});

it("limits vendor references to their own web chunks and still checks those chunks", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-vendor-bundle-test-"));
  try {
    const assets = NodePath.join(directory, "apps/web/dist/assets");
    NodeFS.mkdirSync(assets, { recursive: true });
    const shell = NodePath.join(assets, "ElectronManagedAuthShell-fixture.js");
    NodeFS.writeFileSync(shell, "function encode(value) { return intToBuffer(value); }");
    const engine = NodePath.join(assets, "engine-fixture.js");
    const system = NodePath.join(assets, "system-fixture.js");
    NodeFS.writeFileSync(engine, "Object.entries(SREfeature);");
    NodeFS.writeFileSync(system, "wgxpath.install();");
    const run = () =>
      NodeChildProcess.spawnSync(process.execPath, [checker], {
        cwd: directory,
        encoding: "utf8",
        env: { ...process.env, GITHUB_ACTIONS: "true" },
      });
    const vendor = run();
    expect(vendor.status, vendor.stdout + vendor.stderr).toBe(0);
    NodeFS.appendFileSync(shell, "missingAuthImport();");
    NodeFS.writeFileSync(
      NodePath.join(assets, "main.js"),
      "intToBuffer(SREfeature); wgxpath.install();",
    );
    NodeFS.appendFileSync(engine, "missingSpeechImport(); wgxpath.install();");
    NodeFS.appendFileSync(system, "Object.entries(SREfeature);");
    const missing = run();
    expect(missing.status).not.toBe(0);
    for (const name of [
      "missingAuthImport",
      "missingSpeechImport",
      "intToBuffer",
      "SREfeature",
      "wgxpath",
    ]) {
      expect(missing.stdout + missing.stderr).toContain(name);
    }
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

it("accepts node-gyp-build's guarded Webpack fallback only in desktop bundles", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-bundle-test-"));
  try {
    const desktop = NodePath.join(directory, "apps/desktop/dist-electron");
    NodeFS.mkdirSync(desktop, { recursive: true });
    const output = NodePath.join(desktop, "main.cjs");
    NodeFS.writeFileSync(
      output,
      "const runtimeRequire = typeof __webpack_require__ === 'function' ? __non_webpack_require__ : require; module.exports = runtimeRequire;\n",
    );
    const run = () =>
      NodeChildProcess.spawnSync(process.execPath, [checker, "--desktop"], {
        cwd: directory,
        encoding: "utf8",
        env: { ...process.env, GITHUB_ACTIONS: "true" },
      });
    const guarded = run();
    expect(guarded.status, guarded.stdout + guarded.stderr).toBe(0);
    NodeFS.appendFileSync(output, "missingDesktopImport();\n");
    const missing = run();
    expect(missing.status).not.toBe(0);
    expect(missing.stdout + missing.stderr).toContain("missingDesktopImport");
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});
