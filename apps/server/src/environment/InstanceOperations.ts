import { type ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ServerSelfUpdateError } from "@t3tools/contracts/server";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { cliReleaseChannelOf, desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as NpmRelease from "../cloud/npmRelease.ts";
import * as SelfUpdate from "../cloud/selfUpdate.ts";
import { compareExactServiceVersions, isExactServiceVersion } from "../cloud/serviceProtocol.ts";
import * as GmackoChangelog from "../gmackoChangelog/GmackoChangelog.ts";
import * as ProcessRunner from "../processRunner.ts";

export const UpdateInput = Schema.Struct({
  action: Schema.Literals(["check", "stage", "apply"]),
  targetVersion: Schema.optionalKey(TrimmedNonEmptyString),
});
export const UpdateResult = Schema.Struct({
  status: Schema.Literals(["available", "current", "unsupported", "staged", "handoff"]),
  currentVersion: Schema.String,
  latestVersion: Schema.NullOr(Schema.String),
  method: Schema.NullOr(Schema.Literals(["boot-service", "desktop-managed"])),
  installAllowed: Schema.Boolean,
});

export const RexInput = Schema.Struct({
  action: Schema.Literals(["list", "run", "capture"]),
  sessionId: Schema.optionalKey(TrimmedNonEmptyString),
  blockId: Schema.optionalKey(TrimmedNonEmptyString),
  command: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(128))),
});
export const RexResult = Schema.Struct({
  sessionId: Schema.String,
  blockIds: Schema.Array(Schema.String),
  text: Schema.optionalKey(Schema.String),
  truncated: Schema.optionalKey(Schema.Boolean),
});

type Check<R> = Effect.Effect<unknown, OrchestratorMcpFailure, R>;
export class InstanceOperations extends Context.Service<
  InstanceOperations,
  {
    readonly update: <R>(
      input: typeof UpdateInput.Type,
      descriptor: ExecutionEnvironmentDescriptor,
      check: Check<R>,
    ) => Effect.Effect<typeof UpdateResult.Type, OrchestratorMcpFailure, R>;
    readonly rex: <R>(
      input: typeof RexInput.Type,
      check: Check<R>,
    ) => Effect.Effect<typeof RexResult.Type, OrchestratorMcpFailure, R>;
  }
>()("t3/environment/InstanceOperations") {}

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
const failed = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });
const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const decodeCreated = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ block_ids: Schema.NonEmptyArray(TrimmedNonEmptyString) })),
);

const make = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const releases = yield* NpmRelease.NpmRelease;
  const gmacko = yield* GmackoChangelog.GmackoChangelog;
  const updater = yield* SelfUpdate.ServerSelfUpdate;
  const runner = yield* ProcessRunner.ProcessRunner;

  const latest = Effect.fn("InstanceOperations.latest")(function* (version: string) {
    const channel = desktopUpdateChannelOf(version);
    if (channel === "gmacko") {
      const catalog = yield* gmacko.get({});
      if (catalog.error) return yield* failed(catalog.error);
      return catalog.builds[0]?.version;
    }
    const release = yield* releases
      .get({ spec: channel })
      .pipe(Effect.mapError((error) => failed(error.reason)));
    return release?.version;
  });

  const update: InstanceOperations["Service"]["update"] = Effect.fn("InstanceOperations.update")(
    function* <R>(
      input: typeof UpdateInput.Type,
      descriptor: ExecutionEnvironmentDescriptor,
      check: Check<R>,
    ) {
      const { serverVersion: currentVersion, capabilities } = descriptor;
      const method =
        capabilities.serverSelfUpdate === "boot-service"
          ? ("boot-service" as const)
          : capabilities.serverSelfUpdate === "desktop-managed" && capabilities.desktopAppUpdate
            ? ("desktop-managed" as const)
            : null;
      const installAllowed = env.T3CODE_MCP_ALLOW_UPDATES === "1";
      if (
        !method ||
        !isExactServiceVersion(currentVersion) ||
        cliReleaseChannelOf(currentVersion) === "preview"
      ) {
        if (input.action !== "check")
          return yield* denied("This installation does not support remote updates.");
        return {
          status: "unsupported" as const,
          currentVersion,
          latestVersion: null,
          method,
          installAllowed: false,
        };
      }
      if (input.action !== "check" && !installAllowed)
        return yield* denied("The host has not enabled MCP updates.");
      if (
        input.action === "stage" &&
        (method !== "boot-service" || !capabilities.serverUpdateStaging)
      ) {
        return yield* denied("Only a background service with staging support can stage a release.");
      }
      const latestVersion = yield* latest(currentVersion);
      if (
        !latestVersion ||
        !isExactServiceVersion(latestVersion) ||
        desktopUpdateChannelOf(latestVersion) !== desktopUpdateChannelOf(currentVersion) ||
        cliReleaseChannelOf(latestVersion) !== cliReleaseChannelOf(currentVersion)
      ) {
        return yield* failed("No published release could be verified on the current track.");
      }
      const status = { currentVersion, latestVersion, method, installAllowed };
      const newer = compareExactServiceVersions(latestVersion, currentVersion) > 0;
      if (input.action === "check")
        return { ...status, status: newer ? ("available" as const) : ("current" as const) };
      if (!newer || input.targetVersion !== latestVersion)
        return yield* invalid(
          "Check for updates and supply the exact newer version on this track.",
        );
      yield* check;
      const context = yield* Effect.context<R>();
      const beforeInstall = check.pipe(
        Effect.provide(context),
        Effect.asVoid,
        Effect.mapError((cause) => new ServerSelfUpdateError({ reason: cause.message, cause })),
      );
      const result = yield* updater
        .update({ targetVersion: latestVersion, stageOnly: input.action === "stage" }, (stage) =>
          stage === "installing" ? beforeInstall : Effect.void,
        )
        .pipe(
          Effect.mapError((error) =>
            isMcpFailure(error.cause) ? error.cause : failed(error.reason),
          ),
        );
      if (result.targetVersion !== latestVersion)
        return yield* failed("The release changed during preparation. Check for updates again.");
      if (method === "desktop-managed") {
        if (!result.desktopUpdateToken)
          return yield* failed("The desktop app did not prepare an install.");
        yield* check;
        return yield* updater
          .commitDesktopUpdate(result.desktopUpdateToken)
          .pipe(Effect.mapError((error) => failed(error.reason)));
      }
      return {
        ...status,
        status: input.action === "stage" ? ("staged" as const) : ("handoff" as const),
      };
    },
  );

  const invokeRex = Effect.fn("InstanceOperations.invokeRex")(function* (
    args: readonly string[],
    capture = false,
  ) {
    const result = yield* runner
      .run({
        command: "rex",
        args: ["--autostart=false", "--timeout", "5s", ...args],
        timeout: "10 seconds",
        maxOutputBytes: 64 * 1024,
        outputMode: capture ? "truncate" : "error",
      })
      .pipe(
        Effect.mapError(() =>
          failed("Rex did not respond. Check that the local session is running."),
        ),
      );
    if (result.code !== 0 || result.timedOut || result.stdoutInvalidUtf8)
      return yield* failed("Rex could not complete the operation.");
    return result;
  });
  const rex: InstanceOperations["Service"]["rex"] = Effect.fn("InstanceOperations.rex")(function* <
    R,
  >({ action, sessionId, blockId, command }: typeof RexInput.Type, check: Check<R>) {
    const pinned = env.T3CODE_REX_SESSION?.trim();
    if (
      env.REX_SERVER?.trim() ||
      !pinned ||
      ((action !== "list" || sessionId !== undefined) && sessionId !== pinned)
    ) {
      return yield* denied("Use the Rex session enabled by this host.");
    }
    // Rex also accepts names and ID suffixes. A reused name must not redirect a host grant.
    const sessions = yield* invokeRex(["session", "ls", "--quiet", "--short=false"]);
    if (!sessions.stdout.trim().split(/\s+/).includes(pinned)) {
      return yield* denied("The host-approved Rex session is no longer available.");
    }
    const session = ["-s", pinned];
    if (action === "run") {
      if (
        !command?.[0]?.trim() ||
        command.some((arg) => arg.includes("\0")) ||
        blockId !== undefined
      ) {
        return yield* invalid("Give a command argument array for a new Rex pane.");
      }
      yield* check;
      const result = yield* invokeRex([
        "run",
        ...session,
        "--shell=none",
        "--focus=false",
        "--keep-open",
        "--json",
        "--",
        ...command,
      ]);
      const created = decodeCreated(result.stdout);
      if (Option.isNone(created))
        return yield* failed("Rex returned no block ID. List blocks before trying again.");
      return { sessionId: pinned, blockIds: created.value.block_ids };
    }
    if (command || (action === "capture") !== (blockId !== undefined))
      return yield* invalid("Only capture takes a block ID. Only run takes a command.");
    yield* check;
    const blocks = yield* invokeRex(["block", "ls", ...session, "--quiet", "--short=false"]);
    const blockIds = blocks.stdout.trim().split(/\s+/).filter(Boolean);
    if (!blockId) return { sessionId: pinned, blockIds };
    if (!blockIds.includes(blockId))
      return yield* invalid("Choose a full block ID in this Rex session.");
    yield* check;
    const result = yield* invokeRex(["capture", ...session, "-b", blockId, "--trim"], true);
    return {
      sessionId: pinned,
      blockIds: [blockId],
      text: result.stdout,
      truncated: result.stdoutTruncated,
    };
  });
  return InstanceOperations.of({ update, rex });
});

export const layer = Layer.effect(InstanceOperations, make);
