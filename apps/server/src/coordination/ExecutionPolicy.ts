// oxlint-disable-next-line effecttsgo/node-builtin-import -- policy fingerprints are synchronous SHA256 digests.
import * as NodeCrypto from "node:crypto";
import {
  BobCoordinationError,
  type BobExecutionProfile,
  type BobLocalConfiguration,
  type SubmitExecutionInput,
} from "@t3tools/contracts/bobCoordination";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as Clock from "effect/Clock";
import * as Option from "effect/Option";
import * as Settings from "../serverSettings.ts";
import * as Builder from "./BuilderPolicy.ts";

export const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, entry: unknown) =>
    entry !== null && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)))
      : entry,
  );
export const digest = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(canonical(value)).digest("hex");

export const denied = () =>
  new BobCoordinationError({
    code: "Forbidden",
    status: 403,
    message: "This principal has no current grant for the execution.",
  });
export const invalid = () =>
  new BobCoordinationError({
    code: "InvalidRequest",
    status: 400,
    message: "Invalid execution request.",
  });
export const changed = () =>
  new BobCoordinationError({
    code: "PolicyChanged",
    status: 409,
    message: "The pinned execution policy is no longer current.",
  });
export const stale = () =>
  new BobCoordinationError({
    code: "StaleControl",
    status: 409,
    message: "Refresh the execution before sending this control.",
  });

export const boundToProject = (config: BobLocalConfiguration, request: SubmitExecutionInput) =>
  canonical(config.projects[request.target.projectId]?.target) === canonical(request.target);

// A runtime mode alone cannot contain shell commands or provider tools. The
// bundled ACP replay script only replays display updates and user questions.
// Check the operator-owned executable and exact argv, not just an instance label.
export const makeRuntimeCheck = Effect.gen(function* () {
  const settings = yield* Settings.ServerSettingsService;
  const checkBuilder = yield* Builder.makeCheck;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const executable = yield* HostProcess.ExecutablePath;
  const script = yield* path
    .fromFileUrl(new URL("../../scripts/dev-replay-agent.ts", import.meta.url))
    .pipe(Effect.orElseSucceed(() => ""));
  return Effect.fn("ExecutionPolicy.assertRuntime")(function* (
    profile: BobExecutionProfile,
    projectId?: string,
  ) {
    if (profile.builder || profile.modelSelection.instanceId === Builder.instanceId) {
      if (!projectId) return yield* denied();
      yield* checkBuilder(profile, projectId);
      return;
    }
    if (profile.publication?.mode === "reviewed" && profile.runtimeMode === "full-access") return;
    const unsupported = () =>
      new BobCoordinationError({
        code: "CapabilityUnavailable",
        status: 501,
        message: "Provider cannot enforce the requested tool and publication limits.",
      });
    if (
      profile.modelSelection.instanceId !== "devReplay" ||
      profile.modelSelection.options !== undefined ||
      profile.runtimeMode !== "approval-required" ||
      !["question", "todo-list", "multi-turn", "bench-stream"].includes(
        profile.modelSelection.model,
      )
    )
      return yield* unsupported();
    const live = yield* settings.getSettings.pipe(Effect.mapError(unsupported));
    const instance = live.providerInstances[profile.modelSelection.instanceId];
    if (
      instance?.driver !== "acpRegistry" ||
      instance.enabled === false ||
      instance.environment?.length ||
      canonical(instance.config) !==
        canonical({ source: "local", commandPath: executable, commandArgs: [script] }) ||
      !(yield* fs.exists(script).pipe(Effect.mapError(unsupported)))
    )
      return yield* unsupported();
  });
});

// Store only an opaque session identifier. A restarted server cannot authenticate
// the original HTTP credential again, so consult its live revocation record.
export const makeSessionCheck = Effect.gen(function* () {
  const sessions = yield* AuthSessions.make;
  return Effect.fn("ExecutionPolicy.checkSession")(function* (
    owner: string,
    id: string | null,
    publish: boolean,
  ) {
    if (!id) return yield* denied();
    const row = yield* sessions
      .getById({ sessionId: AuthSessionId.make(id) })
      .pipe(Effect.mapError(denied));
    if (
      Option.isNone(row) ||
      row.value.subject !== owner ||
      row.value.revokedAt ||
      row.value.expiresAt.epochMilliseconds <= (yield* Clock.currentTimeMillis) ||
      !row.value.scopes.includes(AuthOrchestrationOperateScope) ||
      (publish && !row.value.scopes.includes(AuthSourceControlWriteScope))
    )
      return yield* denied();
  });
});
