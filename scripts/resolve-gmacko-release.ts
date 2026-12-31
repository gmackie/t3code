#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

interface GmackoReleaseMetadata {
  readonly baseVersion: string;
  readonly version: string;
  readonly tag: string;
  readonly name: string;
}

const StampSchema = Schema.String.check(Schema.isPattern(/^\d{12}$/));
const DesktopPackageJsonSchema = Schema.Struct({
  version: Schema.NonEmptyString,
});

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);
const decodeDesktopPackageJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DesktopPackageJsonSchema),
);

export const resolveGmackoBaseVersion = (version: string) => {
  const stableCore = version.replace(/[-+].*$/, "");
  if (!/^\d+\.\d+\.\d+$/.test(stableCore)) {
    throw new Error(`Invalid desktop package version '${version}'.`);
  }
  return stableCore;
};

export const resolveGmackoReleaseMetadata = (
  baseVersion: string,
  stamp: string,
): GmackoReleaseMetadata => {
  const version = `${baseVersion}-gmacko.${stamp}`;
  return {
    baseVersion,
    version,
    tag: `v${version}`,
    name: `T3 Code (gmacko) ${version}`,
  };
};

const readDesktopBaseVersion = Effect.fn("readDesktopBaseVersion")(function* (
  rootDir: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspaceRoot = rootDir ? path.resolve(rootDir) : yield* RepoRoot;
  const packageJsonPath = path.join(workspaceRoot, "apps/desktop/package.json");
  const packageJson = yield* fs
    .readFileString(packageJsonPath)
    .pipe(Effect.flatMap(decodeDesktopPackageJson));
  return resolveGmackoBaseVersion(packageJson.version);
});

const writeOutput = Effect.fn("writeOutput")(function* (
  metadata: GmackoReleaseMetadata,
  writeGithubOutput: boolean,
) {
  const fs = yield* FileSystem.FileSystem;

  const entries = [
    ["base_version", metadata.baseVersion],
    ["version", metadata.version],
    ["tag", metadata.tag],
    ["name", metadata.name],
  ] as const;

  if (writeGithubOutput) {
    const githubOutputPath = yield* Config.NonEmptyString("GITHUB_OUTPUT");
    const serialized = entries.map(([key, value]) => `${key}=${value}\n`).join("");
    yield* fs.writeFileString(githubOutputPath, serialized, { flag: "a" });
  } else {
    for (const [key, value] of entries) {
      // oxlint-disable-next-line effecttsgo/global-console-in-effect -- The release CLI prints key-value pairs to standard output.
      console.log(`${key}=${value}`);
    }
  }
});

const command = Command.make(
  "resolve-gmacko-release",
  {
    stamp: Flag.String("stamp").pipe(
      Flag.withSchema(StampSchema),
      Flag.withDescription("Gmacko release timestamp in YYYYMMDDHHMM UTC."),
    ),
    githubOutput: Flag.Boolean("github-output").pipe(
      Flag.withDescription("Write values to GITHUB_OUTPUT instead of stdout."),
      Flag.withDefault(false),
    ),
    root: Flag.String("root").pipe(
      Flag.withDescription("Workspace root used to resolve apps/desktop/package.json."),
      Flag.optional,
    ),
  },
  ({ stamp, githubOutput, root }) =>
    readDesktopBaseVersion(Option.getOrUndefined(root)).pipe(
      Effect.map((baseVersion) => resolveGmackoReleaseMetadata(baseVersion, stamp)),
      Effect.flatMap((metadata) => writeOutput(metadata, githubOutput)),
    ),
).pipe(Command.withDescription("Resolve gmacko release version metadata."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
