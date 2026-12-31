/** Offline setup and guarded foreground start for a single disposable replay project. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { BobLocalConfiguration } from "@t3tools/contracts/bobCoordination";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import packageJson from "../package.json" with { type: "json" };
import * as EnvironmentAuth from "../src/auth/EnvironmentAuth.ts";
import { runCliWith } from "../src/binCli.ts";
import { resolveCliAuthConfig } from "../src/cli/config.ts";
import * as ServerConfig from "../src/config.ts";
import { canonical, digest } from "../src/coordination/ExecutionPolicy.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import { deriveProviderInstanceConfigMap } from "../src/provider/ProviderInstanceRegistryHydration.ts";
import { SCENARIOS } from "./dev-replay-agent.ts";
import * as ProcessRunner from "../src/processRunner.ts";

const identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/));
const Binding = Schema.Struct({
  repository: Schema.String.check(Schema.isPattern(/^[\w-][\w.-]*\/[\w-][\w.-]*$/)),
  subject: identifier,
  team: identifier,
  workspace: identifier,
  issueProject: identifier,
});
const decodeBinding = Schema.decodeEffect(Binding);
const decodeSavedBinding = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ binding: Binding })),
);
const decodeCoordination = Schema.decodeUnknownEffect(BobLocalConfiguration);
class HostCheckFailed extends Schema.TaggedError<HostCheckFailed>()("HostCheckFailed", {
  reason: Schema.String,
}) {}
const refuse = (reason: string) => new HostCheckFailed({ reason });

export const hostLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
  ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)),
);

export const prepareHost = Effect.fn("BobHost.prepareHost")(function* (
  home: string,
  initialize?: typeof Binding.Type,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  const executable = yield* HostProcess.ExecutablePath;
  const env = yield* HostProcess.Environment;
  if (
    env.GIT_DIR ||
    env.GIT_WORK_TREE ||
    env.GIT_INDEX_FILE ||
    env.GIT_OBJECT_DIRECTORY ||
    env.GIT_COMMON_DIR
  )
    return yield* refuse("Remove inherited Git overrides before preparing the disposable host.");
  const baseDir = path.join(home, "t3");
  const cwd = path.join(home, "repo");
  const pinsFile = path.join(home, "pins.json");
  if (!path.isAbsolute(home) || path.resolve(home) !== home || home === path.dirname(home))
    return yield* refuse("Use a dedicated absolute directory.");
  const git = Effect.fnUntraced(function* (...args: string[]) {
    const result = yield* runner.run({
      cwd,
      command: "git",
      args: ["-c", "core.hooksPath=/dev/null", ...args],
      env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0" },
    });
    if (result.code !== 0) return yield* refuse("Cannot confirm disposable Git repository.");
    return result.stdout.trim();
  });
  const binding = yield* (
    initialize
      ? decodeBinding(initialize)
      : fs.readFileString(pinsFile).pipe(
          Effect.flatMap(decodeSavedBinding),
          Effect.map((pins) => pins.binding),
        )
  ).pipe(Effect.mapError(() => refuse("Invalid binding or missing private pins.")));
  if (initialize) yield* fs.makeDirectory(home, { mode: 0o700 });
  if ((yield* fs.realPath(home)) !== home || ((yield* fs.stat(home)).mode & 0o077) !== 0)
    return yield* refuse("Use an owner-only directory at its canonical path.");
  if (initialize) {
    yield* fs.makeDirectory(cwd, { mode: 0o700 });
    yield* git("init", "-q", "-b", "main", "--template=");
    yield* fs.writeFileString(path.join(cwd, "GUIDE.md"), "# Private replay fixture\n");
    yield* git("add", "GUIDE.md");
    yield* git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "Private replay base",
    );
    yield* runCliWith(["project", "add", cwd, "--base-dir", baseDir, "--log-level", "error"], {
      cloudEnabled: false,
    });
  }
  const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none(), {
    quietLogs: true,
    prepareDirectories: false,
  });
  if (
    config.stateDir !== path.join(baseDir, "userdata") ||
    (yield* fs.realPath(config.stateDir)) !== config.stateDir ||
    (yield* fs.realPath(cwd)) !== cwd ||
    (yield* git("rev-parse", "--show-toplevel")) !== cwd ||
    (yield* git("remote")) ||
    (yield* git("status", "--porcelain")) ||
    (yield* git("branch", "--show-current")) !== "main"
  )
    return yield* refuse("The local checkout or state directory has changed.");
  const baseRevision = yield* git("rev-parse", "HEAD");
  // Check first. Opening the normal server layer can otherwise initialize missing state.
  if (
    !(yield* fs.exists(config.dbPath)) ||
    (yield* fs.stat(config.dbPath)).size === 0n ||
    (!initialize && !(yield* fs.readFileString(config.environmentIdPath)).trim())
  )
    return yield* refuse("Missing persisted identity. Restore the complete host.");
  const identity = yield* Effect.gen(function* () {
    const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
      .getEnvironmentId;
    const sql = yield* SqlClient.SqlClient;
    const stores = yield* sql<{ id: string }>`SELECT id FROM bob_execution_store`;
    const projects = yield* (yield* ProjectStore.make).list();
    const project = projects[0];
    if (
      !stores[0]?.id ||
      stores.length !== 1 ||
      !project ||
      projects.length !== 1 ||
      project.workspaceRoot !== cwd ||
      project.archivedAt ||
      project.scripts.length
    )
      return yield* refuse(
        "Expected a single private project, no scripts and a durable admission store.",
      );
    return { environmentId, projectId: project.projectId, storeId: stores[0].id };
  }).pipe(
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(Layer.provideMerge(ServerConfig.layer(config))),
    ),
  );
  const target = {
    environmentId: identity.environmentId,
    projectId: identity.projectId,
    repository: { integrationId: "forgejo", repositoryId: binding.repository },
  };
  const profile = {
    modelSelection: { instanceId: "devReplay", model: "question" },
    runtimeMode: "approval-required",
    subjects: [binding.subject],
    publication: { mode: "disabled" },
  };
  const coordination = yield* decodeCoordination({
    projects: {
      [identity.projectId]: {
        target,
        issueProject: {
          integrationId: "kanbanger",
          workspaceId: binding.workspace,
          teamId: binding.team,
          projectId: binding.issueProject,
        },
      },
    },
    executionProfiles: { planner: profile },
  });
  const script = yield* path.fromFileUrl(new URL("./dev-replay-agent.ts", import.meta.url));
  const scenario = SCENARIOS.find(({ id }) => id === profile.modelSelection.model);
  if (!scenario) return yield* refuse("Missing replay scenario.");
  const transcript = yield* path.fromFileUrl(new URL(scenario.file, import.meta.url));
  const defaults = deriveProviderInstanceConfigMap(DEFAULT_SERVER_SETTINGS);
  const settings = {
    providerInstances: {
      ...Object.fromEntries(
        Object.entries(defaults).map(([id, instance]) => [
          id,
          { driver: instance.driver, enabled: false },
        ]),
      ),
      devReplay: {
        driver: "acpRegistry",
        enabled: true,
        config: { source: "local", commandPath: executable, commandArgs: [script] },
      },
    },
    telemetryTier: "off",
    promptSuggestionsEnabled: false,
    providerDisplayNamesMigrated: true,
    projectSettingsFolded: true,
  };
  const nodeVersion = yield* runner.run({ command: executable, args: ["--version"], cwd });
  if (nodeVersion.code !== 0) return yield* refuse("Cannot verify Node runtime.");
  const pins = {
    binding,
    target,
    storeId: identity.storeId,
    baseRevision,
    policyDigest: digest(coordination.executionProfiles.planner),
    serverVersion: packageJson.version,
    nodeVersion: nodeVersion.stdout.trim(),
    gitVersion: yield* git("--version"),
    replayDigest: digest(yield* fs.readFileString(script)),
    transcriptDigest: digest(yield* fs.readFileString(transcript)),
  };
  for (const [file, value] of [
    [config.settingsPath, settings],
    [path.join(config.stateDir, "bob-coordination.json"), coordination],
    [pinsFile, pins],
  ] as const) {
    const text = canonical(value) + "\n";
    if (initialize) yield* fs.writeFileString(file, text, { mode: 0o600, flag: "wx" });
    else if ((yield* fs.readFileString(file)) !== text)
      return yield* refuse(
        "Private pins or configuration changed. Stop and reconcile before starting.",
      );
  }
  return { pins, config, cwd };
});

const home = Flag.String("home");
const cli = Command.make("bob-host").pipe(
  Command.withSubcommands([
    Command.make(
      "init",
      {
        home,
        repository: Flag.String("repository"),
        subject: Flag.String("subject"),
        workspace: Flag.String("workspace"),
        team: Flag.String("team"),
        issueProject: Flag.String("issue-project"),
      },
      ({ home, ...binding }) =>
        prepareHost(home, binding).pipe(
          Effect.andThen(
            Console.log("Private replay project created. Preserve pins.json separately."),
          ),
        ),
    ),
    Command.make("check", { home }, ({ home }) =>
      prepareHost(home).pipe(Effect.andThen(Console.log("Private host identity verified."))),
    ),
    Command.make("start", { home, port: Flag.Int("port") }, ({ home, port }) =>
      Effect.gen(function* () {
        const { config, cwd } = yield* prepareHost(home);
        yield* runCliWith(
          [
            "start",
            "--base-dir",
            config.baseDir,
            "--host",
            "127.0.0.1",
            "--port",
            String(port),
            "--mode",
            "desktop",
            "--no-browser",
            cwd,
          ],
          { cloudEnabled: false },
        );
      }),
    ),
  ]),
);
if (import.meta.main)
  Command.run(cli, { version: packageJson.version }).pipe(
    Effect.provide(hostLayer),
    NodeRuntime.runMain,
  );
