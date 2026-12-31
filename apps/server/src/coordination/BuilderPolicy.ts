import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  BobBuilderUsage,
  BobCoordinationError,
  type BobBuilderGrant,
  type BobExecutionProfile,
} from "@t3tools/contracts/bobCoordination";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Settings from "../serverSettings.ts";
import * as ManagedProviders from "../policy/managedProviders.ts";
import * as Registry from "../orchestration-v2/ProviderAdapterRegistry.ts";

export const instanceId = ProviderInstanceId.make("bobBuilder");
export const driver = ProviderDriverKind.make("bobBuilder");
export const allowed = (settings: Settings.ServerSettingsService["Service"]) =>
  ManagedProviders.disallowedDriverReason(settings.managedPolicy, driver) === undefined;
export const model = "gpt-4.1-mini-2025-04-14";
export const decodeUsage = Schema.decodeEffect(Schema.fromJsonString(BobBuilderUsage));
export const initialUsage = (grant: BobBuilderGrant, claimed: boolean): BobBuilderUsage => ({
  state: claimed ? "unknown" : "settled",
  currency: grant.currency,
  priceId: grant.priceId,
  payerId: grant.payerId,
  inputTokens: claimed ? null : 0,
  outputTokens: claimed ? null : 0,
  costCents: claimed ? null : 0,
  providerRequestId: null,
});

export const charge = (grant: BobBuilderGrant, input: number, output: number) =>
  Math.ceil((input * grant.inputMicrosPerToken + output * grant.outputMicrosPerToken) / 10_000);

const readCredential = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      apiKey: Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/^\S+$/)),
      projectId: ProjectId,
      payerId: Schema.String,
      priceId: Schema.String,
      inputMicrosPerToken: Schema.Int,
      outputMicrosPerToken: Schema.Int,
      expiresAt: Schema.String,
    }),
  ),
);
const unavailable = () =>
  new BobCoordinationError({
    code: "CapabilityUnavailable",
    status: 501,
    message:
      "The private Builder needs a current reviewed price, account, project and enforceable limit.",
  });
const current = (expiresAt: string, now: number) =>
  expiresAt.endsWith("Z") && Date.parse(expiresAt) > now;

export const makeCheck = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const server = yield* ServerConfig.ServerConfig;
  const settings = yield* Settings.ServerSettingsService;
  const projects = yield* ProjectStore.make;
  // Admission sees the decorated registry, the running broker sees the host's
  // registry. Both list only ordinary providers. A private launch needs a free ID.
  const registry = yield* Effect.serviceOption(Registry.ProviderAdapterRegistryV2);
  const location = `${server.stateDir}/bob-builder.json`;
  return Effect.fn("BuilderPolicy.check")(function* (
    profile: BobExecutionProfile,
    project: string,
  ) {
    const grant = profile.builder;
    const now = yield* Clock.currentTimeMillis;
    if (
      !grant ||
      profile.modelSelection.instanceId !== instanceId ||
      profile.modelSelection.model !== model ||
      profile.modelSelection.options !== undefined ||
      profile.publication?.mode !== "disabled" ||
      profile.runtimeMode !== "approval-required" ||
      !current(grant.expiresAt, now) ||
      grant.maxInputTokens + grant.maxOutputTokens > 1_047_576 ||
      charge(grant, grant.maxInputTokens, grant.maxOutputTokens) > grant.maxCostCents
    )
      return yield* unavailable();
    const projectId = ProjectId.make(project);
    const live = yield* settings.getSettings;
    const row = yield* projects.get(projectId);
    if (
      Option.isNone(row) ||
      row.value.archivedAt ||
      row.value.scripts.length ||
      !allowed(settings) ||
      live.providerInstances[instanceId] ||
      Option.isNone(registry) ||
      (yield* registry.value.list()).includes(instanceId) ||
      live.projectSettingsOverrides[projectId]?.providerInstances?.[instanceId]?.enabled !== true
    )
      return yield* unavailable();
    const stat = yield* fs.lstat(location);
    if (stat.type !== "File" || (stat.mode & 0o077) !== 0 || stat.size > 8192n)
      return yield* unavailable();
    const credential = yield* readCredential(yield* fs.readFileString(location));
    if (
      credential.projectId !== projectId ||
      credential.payerId !== grant.payerId ||
      credential.priceId !== grant.priceId ||
      !current(credential.expiresAt, now) ||
      Date.parse(credential.expiresAt) < Date.parse(grant.expiresAt) ||
      credential.inputMicrosPerToken !== grant.inputMicrosPerToken ||
      credential.outputMicrosPerToken !== grant.outputMicrosPerToken
    )
      return yield* unavailable();
    return Redacted.make(credential.apiKey);
  }, Effect.mapError(unavailable));
});
