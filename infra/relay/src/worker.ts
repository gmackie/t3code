import * as Alchemy from "alchemy";
import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as HttpMiddleware from "effect/http/HttpMiddleware";

import { relayIdentityOrigin } from "@t3tools/shared/relayUrl";
import { RelayManagedEndpointProvider } from "@t3tools/contracts/relay";

import * as AccountEmails from "./accounts/AccountEmails.ts";
import { gmackoTelemetrySettings, withGmackoTelemetry } from "./gmackoTelemetry.ts";
import * as RelayHttpApi from "./http/Api.ts";
import * as AgentActivityPublisher from "./agentActivity/AgentActivityPublisher.ts";
import * as ApnsDeliveries from "./agentActivity/ApnsDeliveries.ts";
import * as ApnsDeliveryQueue from "./agentActivity/ApnsDeliveryQueue.ts";
import * as FcmDeliveryQueueConsumer from "./agentActivity/FcmDeliveryQueueConsumer.ts";
import * as FcmDeliveryQueueSender from "./agentActivity/FcmDeliveryQueueSender.ts";
import { CloudMintKeyPair } from "./auth/CloudMintKeyPair.ts";
import * as IdentityProvider from "./auth/IdentityProvider.ts";
import * as ClerkHttpClient from "./auth/ClerkHttpClient.ts";
import * as CloudflareApiPause from "./environments/CloudflareApiPause.ts";
import * as RelayConfiguration from "./Config.ts";
import * as DatabaseHealth from "./databaseHealth.ts";
import * as RelayDb from "./db.ts";
import { MANAGED_ENDPOINT_ZONE_OWNER_STAGE, RELAY_API_SETTINGS } from "./deploymentConfig.ts";

import * as EnvironmentConnector from "./environments/EnvironmentConnector.ts";
import * as HostRequests from "./environments/HostRequests.ts";
import * as ManagedEndpointProvider from "./environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReleaseQueue from "./environments/ManagedEndpointReleaseQueue.ts";
import { Edge } from "./transport/EdgeWorker.ts";
import * as T3RelayEndpointControl from "./transport/T3RelayEndpointControl.ts";
import * as ManagedTunnelBinding from "./environments/ManagedTunnelBinding.ts";
import * as HookForwarder from "./hooks/HookForwarder.ts";
import * as HistoryMirrorObject from "./historyMirror/HistoryMirrorObject.ts";
import * as HistoryMirrors from "./historyMirror/HistoryMirrors.ts";
import * as HookInbox from "./hooks/HookInbox.ts";
import * as HookInboxObject from "./hooks/HookInboxObject.ts";
import * as MobileTelemetry from "./mobileTelemetry/MobileTelemetry.ts";
import * as Observability from "./observability.ts";
import { RelayObservability } from "./observability.ts";
import {
  RelayApnsDeliveryDeadLetterQueue,
  RelayApnsDeliveryQueue,
  RelayFcmDeliveryDeadLetterQueue,
  RelayFcmDeliveryQueue,
  RelayTunnelReleaseDeadLetterQueue,
  RelayTunnelReleaseQueue,
} from "./queues.ts";
import * as RelayRuntime from "./runtime.ts";
import * as SharedCache from "./SharedCache.ts";
import { ManagedEndpointZone, RelayApiZone, RelayDeploymentConfig } from "./zone.ts";

const PortalGrantKey = Alchemy.makeRandom("PortalGrantKey", { bytes: 32 });
const ApnsDeliveryJobSigningSecret = Alchemy.makeRandom("ApnsDeliveryJobSigningSecret", {
  bytes: 32,
});
// Replacing it only turns every cached connector token into a cache miss.
const ManagedEndpointConnectorTokenKey = Alchemy.makeRandom("ManagedEndpointConnectorTokenKey", {
  bytes: 32,
});

export class Api extends Cloudflare.Worker<Api, {}>()("Api") {}

const relayWorkerTelemetry = (
  observability: Effect.Success<typeof RelayObservability>,
): Layer.Layer<never> => {
  if (!observability.axiomEnabled) return Layer.empty;
  return Axiom.Telemetry({
    serviceName: "t3code-relay",
    token: observability.workerIngestToken,
    traces: observability.traces,
  });
};

const bindPlanetscaleMetrics = Effect.gen(function* () {
  const tokenId = yield* Config.option(Config.String("PLANETSCALE_METRICS_TOKEN_ID"));
  const token = yield* Config.option(Config.Redacted("PLANETSCALE_METRICS_TOKEN"));
  if (Option.isNone(tokenId) || Option.isNone(token)) return undefined;

  const { database, branch } = yield* RelayDb.PlanetscaleDatabase;
  const branchName = branch ? branch.name : database.defaultBranch;
  return Effect.all({
    organization: yield* database.organization,
    database: yield* database.name,
    branch: yield* branchName,
    tokenId: Effect.succeed(tokenId.value),
    token: Effect.succeed(token.value),
  });
});

export const layer = Api.make(
  RelayDeploymentConfig.pipe(
    Effect.map(({ relayPublicDomain }) => ({
      main: import.meta.filename,
      ...RELAY_API_SETTINGS,
      domain: relayPublicDomain,
    })),
    Effect.orDie,
  ),
  Effect.gen(function* () {
    const { relayPublicOrigin, stage, relayApiZoneName } = yield* RelayDeploymentConfig;
    const apnsDeliveryQueue = yield* RelayApnsDeliveryQueue;
    const apnsDeliveryDeadLetterQueue = yield* RelayApnsDeliveryDeadLetterQueue;
    const fcmDeliveryQueue = yield* RelayFcmDeliveryQueue;
    const fcmDeliveryDeadLetterQueue = yield* RelayFcmDeliveryDeadLetterQueue;
    const tunnelReleaseQueue = yield* RelayTunnelReleaseQueue;
    const tunnelReleaseDeadLetterQueue = yield* RelayTunnelReleaseDeadLetterQueue;
    const cloudMintKeyPair = yield* CloudMintKeyPair;
    const relayApiZone = yield* RelayApiZone;
    const managedEndpointZone = yield* ManagedEndpointZone;
    const randomPortalGrantKey = yield* PortalGrantKey;
    const randomApnsDeliveryJobSigningSecret = yield* ApnsDeliveryJobSigningSecret;
    const randomConnectorTokenKey = yield* ManagedEndpointConnectorTokenKey;
    const observability = yield* RelayObservability;
    const versionMetadata = yield* Cloudflare.Workers.VersionMetadata();

    const apnsEnabled = yield* Config.Boolean("APNS_ENABLED").pipe(Config.withDefault(true));
    const apnsCredentials = apnsEnabled
      ? {
          environment: yield* Config.schema(RelayConfiguration.ApnsEnvironment, "APNS_ENVIRONMENT"),
          teamId: yield* Config.String("APNS_TEAM_ID"),
          keyId: yield* Config.String("APNS_KEY_ID"),
          bundleId: yield* Config.String("APNS_BUNDLE_ID"),
          privateKey: yield* Config.Redacted("APNS_PRIVATE_KEY"),
        }
      : null;
    const fcmServiceAccount = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.Redacted("FCM_SERVICE_ACCOUNT")),
        (value) => Redacted.value(value).trim().length > 0,
      ),
    );
    const portalGrantKey = yield* randomPortalGrantKey;
    const apnsDeliveryJobSigningSecret = yield* randomApnsDeliveryJobSigningSecret;
    const connectorTokenKey = yield* randomConnectorTokenKey;
    const apnsDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(apnsDeliveryQueue);
    const fcmDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(fcmDeliveryQueue);
    const tunnelReleaseQueueSender = yield* Cloudflare.Queues.WriteQueue(tunnelReleaseQueue);

    const oidcIssuer = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.String("OIDC_ISSUER")),
        (value) => value.trim().length > 0,
      ),
    );
    const oidcAudience = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.String("OIDC_AUDIENCE")),
        (value) => value.trim().length > 0,
      ),
    );
    const oidcAllowedSubject = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.String("OIDC_ALLOWED_SUBJECT")),
        (value) => value.trim().length > 0,
      ),
    );
    const clerkSecretKey =
      oidcIssuer && oidcAudience
        ? Option.getOrElse(yield* Config.option(Config.Redacted("CLERK_SECRET_KEY")), () =>
            Redacted.make(""),
          )
        : yield* Config.Redacted("CLERK_SECRET_KEY");
    const clerkPublishableKey =
      oidcIssuer && oidcAudience
        ? Option.getOrElse(yield* Config.option(Config.String("CLERK_PUBLISHABLE_KEY")), () => "")
        : yield* Config.String("CLERK_PUBLISHABLE_KEY");
    const clerkJwtAudience =
      oidcIssuer && oidcAudience
        ? Option.getOrElse(yield* Config.option(Config.String("CLERK_JWT_AUDIENCE")), () => "")
        : yield* Config.String("CLERK_JWT_AUDIENCE");
    const clerkWebhookSigningSecret = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.Redacted("CLERK_WEBHOOK_SIGNING_SECRET")),
        (value) => Redacted.value(value).trim().length > 0,
      ),
    );
    const t3ChatLinkSecret = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.Redacted("T3CHAT_LINK_SECRET")),
        (value) => Redacted.value(value).trim().length > 0,
      ),
    );
    const t3ChatBaseUrl = yield* Config.String("T3CHAT_URL").pipe(
      Config.withDefault("https://t3.chat"),
    );

    const cloudMintPrivateKey = yield* cloudMintKeyPair.privateKey;
    const cloudMintPublicKey = yield* cloudMintKeyPair.publicKey;
    const relayHyperdrive = yield* RelayDb.RelayHyperdrive;
    const hyperdrive = yield* Cloudflare.Hyperdrive.Connect(relayHyperdrive);
    // Named statements collide behind Hyperdrive transaction pooling (Effect-TS/effect#8320); use unnamed statements.
    const db = yield* Drizzle.Postgres(hyperdrive.connectionString, {
      client: { prepare: false },
    });

    const managedEndpointTunnelBinding = yield* ManagedTunnelBinding.ManagedTunnel();
    const hyperdriveAnalytics = observability.axiomEnabled
      ? Effect.all({
          accountId: yield* observability.analyticsToken.accountId,
          apiToken: yield* observability.analyticsToken.value,
          configId: yield* relayHyperdrive.hyperdriveId,
        })
      : undefined;
    const planetscaleMetrics = observability.axiomEnabled
      ? yield* bindPlanetscaleMetrics
      : undefined;
    // Keep Worker custom-domain reconciliation ordered after API zone provisioning.
    yield* yield* relayApiZone.zoneId;
    const managedEndpointDnsBinding = yield* Cloudflare.DNS.ReadWriteDns(managedEndpointZone);
    const blderZone =
      stage === "prod" && relayIdentityOrigin(relayPublicOrigin) === "https://relay.gmac.io"
        ? Option.getOrUndefined(
            yield* Config.option(Config.NonEmptyString("RELAY_BLDER_TUNNEL_ZONE_ID")),
          )
        : undefined;
    const managedEndpointZoneName = yield* managedEndpointZone.name;
    const preferredManagedEndpointProvider = yield* Config.schema(
      RelayManagedEndpointProvider,
      "RELAY_MANAGED_ENDPOINT_PROVIDER",
    ).pipe(Config.withDefault("cloudflare_tunnel"));
    const managedEndpointCleanupMode = yield* RelayConfiguration.managedEndpointCleanupModeConfig;
    const legacyManagedEndpointCleanupMode =
      yield* RelayConfiguration.legacyManagedEndpointCleanupModeConfig;
    const legacyTunnelGraceMinutes = Option.getOrUndefined(
      yield* RelayConfiguration.legacyTunnelGraceMinutesConfig,
    );
    // Endpoint keys and their hashes differ by stage, including in shared accounts.
    const hookRateLimit = yield* Cloudflare.RateLimit("HOOK_RATE_LIMIT", {
      namespaceId: 1001,
      simple: {
        limit: HookForwarder.RELAY_HOOK_RATE_LIMIT.limit,
        period: HookForwarder.RELAY_HOOK_RATE_LIMIT.periodSeconds,
      },
    });
    const hookEndpointRateLimit = yield* Cloudflare.RateLimit("HOOK_ENDPOINT_RATE_LIMIT", {
      namespaceId: 1002,
      simple: {
        limit: HookForwarder.RELAY_HOOK_ENDPOINT_RATE_LIMIT.limit,
        period: HookForwarder.RELAY_HOOK_ENDPOINT_RATE_LIMIT.periodSeconds,
      },
    });
    const hookInboxes = yield* HookInboxObject.HookInboxObject;
    const historyMirrorObjects = yield* HistoryMirrorObject.HistoryMirrorObject;
    const mobileTelemetryRateLimit = yield* Cloudflare.RateLimit("MOBILE_TELEMETRY_RATE_LIMIT", {
      namespaceId: 1003,
      simple: {
        limit: MobileTelemetry.MOBILE_TELEMETRY_RATE_LIMIT.limit,
        period: MobileTelemetry.MOBILE_TELEMETRY_RATE_LIMIT.periodSeconds,
      },
    });
    const hostRequestCreateRateLimit = yield* Cloudflare.RateLimit(
      "HOST_REQUEST_CREATE_RATE_LIMIT",
      {
        namespaceId: 1004,
        simple: {
          limit: HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.limit,
          period: HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.periodSeconds,
        },
      },
    );
    const agentActivityPublishRateLimit = yield* Cloudflare.RateLimit(
      "AGENT_ACTIVITY_PUBLISH_RATE_LIMIT",
      {
        namespaceId: 1005,
        simple: {
          limit: AgentActivityPublisher.AGENT_ACTIVITY_PUBLISH_RATE_LIMIT.limit,
          period: AgentActivityPublisher.AGENT_ACTIVITY_PUBLISH_RATE_LIMIT.periodSeconds,
        },
      },
    );
    const connectProofRateLimit = yield* Cloudflare.RateLimit("CONNECT_PROOF_RATE_LIMIT", {
      namespaceId: 1006,
      simple: {
        limit: EnvironmentConnector.CONNECT_PROOF_RATE_LIMIT.limit,
        period: EnvironmentConnector.CONNECT_PROOF_RATE_LIMIT.periodSeconds,
      },
    });
    const mobileSourceMaps = yield* Cloudflare.R2.ReadBucket(observability.mobileSourceMaps);
    // Yielding an Output registers a Worker binding named after the output's
    // text. Output.literal("") therefore uploads a binding with an empty name,
    // which the Workers API rejects. Disabled Axiom destinations stay local.
    const mobileTelemetry = observability.axiomEnabled
      ? {
          token: yield* observability.mobileTelemetryIngestToken.token,
          tracesUrl: yield* observability.traces.otelTracesEndpoint,
          tracesDataset: yield* observability.traces.name,
          logsUrl: yield* observability.mobileLogs.otelLogsEndpoint,
          logsDataset: yield* observability.mobileLogs.name,
          metricsUrl: yield* observability.mobileMetrics.otelMetricsEndpoint,
          metricsDataset: yield* observability.mobileMetrics.name,
        }
      : {
          token: Effect.succeed(Redacted.make("")),
          tracesUrl: Effect.succeed(""),
          tracesDataset: Effect.succeed(""),
          logsUrl: Effect.succeed(""),
          logsDataset: Effect.succeed(""),
          metricsUrl: Effect.succeed(""),
          metricsDataset: Effect.succeed(""),
        };

    const alchemyRuntimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    const relayEdge = yield* Cloudflare.Workers.bindWorker(Edge);
    const t3RelayEndpointControlLayer = T3RelayEndpointControl.layerWorkerBinding(
      relayEdge,
      alchemyRuntimeContext,
    );

    // Every stage sends from the production subdomain; only production owns it.
    const accountEmailSender = AccountEmails.accountEmailSender(relayApiZoneName);
    if (stage === MANAGED_ENDPOINT_ZONE_OWNER_STAGE) {
      yield* Cloudflare.Email.SendingSubdomain("AccountEmailDomain", {
        zoneId: relayApiZone.zoneId,
        name: accountEmailSender.domain,
        previewEnabled: false,
      });
    }
    const accountEmail = yield* Cloudflare.Email.Send(
      yield* Cloudflare.Email.SendEmail("ACCOUNT_EMAIL", {
        allowedSenderAddresses: [accountEmailSender.address],
      }),
    );

    const loadSettings = Effect.gen(function* () {
      return RelayConfiguration.RelayConfiguration.of({
        relayIssuer: relayIdentityOrigin(relayPublicOrigin),
        portalGrantKey: yield* portalGrantKey,
        ...(fcmServiceAccount ? { fcmServiceAccount } : {}),
        apns: apnsCredentials,
        apnsDeliveryJobSigningSecret: yield* apnsDeliveryJobSigningSecret,
        clerkSecretKey,
        clerkPublishableKey,
        clerkJwtAudience,
        ...(oidcIssuer && oidcAudience
          ? {
              oidcIssuer: oidcIssuer.trim(),
              oidcAudience: oidcAudience.trim(),
              ...(oidcAllowedSubject ? { oidcAllowedSubject: oidcAllowedSubject.trim() } : {}),
            }
          : {}),
        ...(clerkWebhookSigningSecret ? { clerkWebhookSigningSecret } : {}),
        cloudMintPrivateKey: yield* cloudMintPrivateKey,
        cloudMintPublicKey: yield* cloudMintPublicKey,
        managedEndpointBaseDomain: yield* managedEndpointZoneName,
        blderTunnelZone: blderZone !== undefined,
        managedEndpointNamespace: stage,
        preferredManagedEndpointProvider,
        managedEndpointCleanupMode,
        legacyManagedEndpointCleanupMode,
        ...(legacyTunnelGraceMinutes === undefined ? {} : { legacyTunnelGraceMinutes }),
        managedEndpointConnectorTokenKey: yield* connectorTokenKey,
        ...(t3ChatLinkSecret
          ? { t3Chat: { baseUrl: t3ChatBaseUrl, linkSecret: t3ChatLinkSecret } }
          : {}),
      });
    });

    const inboxCall =
      <A>(operation: HookInbox.HookInboxError["operation"], endpointKey: string) =>
      (effect: Effect.Effect<A, never, Alchemy.RuntimeContext>) =>
        effect.pipe(
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
          Effect.catchCause((cause) =>
            Effect.fail(
              new HookInbox.HookInboxError({
                operation,
                endpointKey,
                cause: Cause.squash(cause),
              }),
            ),
          ),
        );
    const layerHookInbox = Layer.succeed(HookInbox.HookInbox, {
      hold: Effect.fn("HookInbox.hold")(function ({ endpointKey, baseUrl, hook }) {
        return hookInboxes
          .getByName(endpointKey)
          .hold(hook, baseUrl)
          .pipe(inboxCall("hold", endpointKey));
      }),
      wake: Effect.fn("HookInbox.wake")(function ({ endpointKey, baseUrl }) {
        return hookInboxes
          .getByName(endpointKey)
          .wake(baseUrl)
          .pipe(inboxCall("wake", endpointKey));
      }),
      clear: Effect.fn("HookInbox.clear")(function ({ endpointKey }) {
        return hookInboxes.getByName(endpointKey).clear().pipe(inboxCall("clear", endpointKey));
      }),
    });

    const mirrorCall =
      <A>(operation: HistoryMirrors.HistoryMirrorError["operation"]) =>
      (effect: Effect.Effect<A, never, Alchemy.RuntimeContext>) =>
        effect.pipe(
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
          Effect.catchCause((cause) =>
            Effect.fail(
              new HistoryMirrors.HistoryMirrorError({ operation, cause: Cause.squash(cause) }),
            ),
          ),
        );
    const mirrorOf = (owner: HistoryMirrors.HistoryMirrorOwner) =>
      historyMirrorObjects.getByName(HistoryMirrors.historyMirrorName(owner));
    const layerHistoryMirrors = Layer.succeed(HistoryMirrors.HistoryMirrors, {
      state: Effect.fn("HistoryMirrors.state")(function (owner) {
        return mirrorOf(owner).state().pipe(mirrorCall("state"));
      }),
      publish: Effect.fn("HistoryMirrors.publish")(function (owner, batch) {
        return mirrorOf(owner).publish(batch).pipe(mirrorCall("publish"));
      }),
      changes: Effect.fn("HistoryMirrors.changes")(function (owner, userId, query) {
        return mirrorOf(owner)
          .changes(owner.environmentId, userId, query)
          .pipe(mirrorCall("changes"));
      }),
      clear: Effect.fn("HistoryMirrors.clear")(function (owner) {
        return mirrorOf(owner).clear().pipe(mirrorCall("clear"));
      }),
    });

    const layerConfig = Layer.effect(RelayConfiguration.RelayConfiguration, loadSettings);
    const layerDb = Layer.succeed(RelayDb.RelayDb, db);
    const layerCloudflareClients = ManagedEndpointProvider.layerCloudflareClients(
      managedEndpointTunnelBinding,
      managedEndpointDnsBinding,
      alchemyRuntimeContext,
      blderZone,
    );
    const layerApnsQueueSender = Layer.succeed(
      ApnsDeliveryQueue.ApnsDeliveryQueueSender,
      ApnsDeliveryQueue.ApnsDeliveryQueueSender.of({
        send: Effect.fn("ApnsDeliveryQueueSender.send")(
          function* (body) {
            return yield* apnsDeliveryQueueSender.send(body);
          },
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
        ),
      }),
    );
    const layerFcmQueueSender = Layer.succeed(
      FcmDeliveryQueueSender.FcmDeliveryQueueSender,
      FcmDeliveryQueueSender.FcmDeliveryQueueSender.of({
        send: Effect.fn("FcmDeliveryQueueSender.send")(
          function* (body) {
            return yield* fcmDeliveryQueueSender.send(body);
          },
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
        ),
      }),
    );
    const layerTunnelReleaseQueueSender = Layer.succeed(
      ManagedEndpointReleaseQueue.ManagedEndpointReleaseQueueSender,
      ManagedEndpointReleaseQueue.ManagedEndpointReleaseQueueSender.of({
        sendBatch: Effect.fn("ManagedEndpointReleaseQueueSender.sendBatch")(
          function* (jobs) {
            // Cloudflare accepts at most 100 messages per sendBatch call.
            yield* Effect.forEach(
              Arr.chunksOf(jobs, 100),
              (chunk) => tunnelReleaseQueueSender.sendBatch(chunk.map((body) => ({ body }))),
              { discard: true },
            );
          },
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
        ),
      }),
    );
    const layerAccountEmails = AccountEmails.layer({
      from: accountEmailSender.address,
      send: (message) =>
        accountEmail
          .send(message)
          .pipe(Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext)),
    });

    const layerRuntime = RelayRuntime.layerRelayRuntime.pipe(
      Layer.provideMerge(
        layerCloudflareClients.pipe(
          Layer.provide(CloudflareApiPause.layer),
          Layer.provide(RelayRuntime.layerWebcrypto),
        ),
      ),
      Layer.provideMerge(
        Layer.mergeAll(
          layerHookInbox,
          layerHistoryMirrors,
          layerAccountEmails,
          layerApnsQueueSender,
          layerFcmQueueSender,
          layerTunnelReleaseQueueSender,
          t3RelayEndpointControlLayer,
          SharedCache.layerCloudflare(relayPublicOrigin),
        ),
      ),
      Layer.provideMerge(
        IdentityProvider.layerClerk.pipe(
          Layer.provide(ClerkHttpClient.layer),
          Layer.provide(RelayRuntime.layerWebcrypto),
        ),
      ),
      Layer.provideMerge(layerDb),
      Layer.provideMerge(layerConfig),
    );

    // Fails open: a limiter outage must not drop webhooks or app telemetry.
    const allowWith =
      (
        limiter: typeof hookRateLimit,
        failedOpenAttribute = "relay.hook.rate_limiter_failed_open",
      ) =>
      (key: string): Effect.Effect<boolean> =>
        limiter.limit({ key }).pipe(
          Effect.map((result) => result.success),
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
          Effect.catch((error) =>
            Effect.logWarning("Rate limiter unavailable", { error: error.message }).pipe(
              Effect.andThen(Effect.annotateCurrentSpan({ [failedOpenAttribute]: true })),
              Effect.as(true),
            ),
          ),
        );
    const layerHookRateLimiter = Layer.succeed(HookForwarder.HookRateLimiter, {
      allowHook: allowWith(hookRateLimit),
      allowEndpoint: allowWith(hookEndpointRateLimit),
    });
    const layerHostRequestRateLimiter = Layer.succeed(HostRequests.HostRequestRateLimiter, {
      allowCreate: allowWith(
        hostRequestCreateRateLimit,
        "relay.host_requests.rate_limiter_failed_open",
      ),
    });
    const layerConnectProofRateLimiter = Layer.succeed(
      EnvironmentConnector.ConnectProofRateLimiter,
      { allow: allowWith(connectProofRateLimit, "relay.connect.rate_limiter_failed_open") },
    );
    const layerAgentActivityPublishRateLimiter = Layer.succeed(
      AgentActivityPublisher.AgentActivityPublishRateLimiter,
      {
        allow: allowWith(
          agentActivityPublishRateLimit,
          "relay.agent_activity.rate_limiter_failed_open",
        ),
      },
    );

    // `fetch` rebuilds its layers per request; the source map cache must outlive one.
    const mobileSourceMapLookups = yield* MobileTelemetry.SourceMaps.pipe(
      Effect.provide(MobileTelemetry.layerSourceMaps),
      Effect.provideService(MobileTelemetry.SourceMapObjects, {
        get: (key) =>
          mobileSourceMaps.get(key).pipe(
            Effect.map((object) =>
              object === null
                ? undefined
                : {
                    size: object.size,
                    text: object.text().pipe(
                      Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
                      Effect.mapError(
                        (cause) => new MobileTelemetry.SourceMapObjectError({ key, cause }),
                      ),
                    ),
                  },
            ),
            Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
            Effect.mapError((cause) => new MobileTelemetry.SourceMapObjectError({ key, cause })),
          ),
      }),
    );
    const layerMobileTelemetry = MobileTelemetry.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.effect(
            MobileTelemetry.MobileTelemetrySettings,
            Effect.gen(function* () {
              return MobileTelemetry.MobileTelemetrySettings.of({
                axiomToken: yield* mobileTelemetry.token,
                destinations: {
                  traces: {
                    url: yield* mobileTelemetry.tracesUrl,
                    dataset: yield* mobileTelemetry.tracesDataset,
                  },
                  logs: {
                    url: yield* mobileTelemetry.logsUrl,
                    dataset: yield* mobileTelemetry.logsDataset,
                  },
                  metrics: {
                    url: yield* mobileTelemetry.metricsUrl,
                    dataset: yield* mobileTelemetry.metricsDataset,
                  },
                },
              });
            }),
          ),
          Layer.succeed(MobileTelemetry.MobileTelemetryRateLimiter, {
            allow: allowWith(
              mobileTelemetryRateLimit,
              "relay.mobile_telemetry.rate_limiter_failed_open",
            ),
          }),
          Layer.succeed(MobileTelemetry.SourceMaps, mobileSourceMapLookups),
        ),
      ),
    );

    // VersionMetadata() above declares this binding; /health reads it raw to tolerate its absence.
    const env = yield* Cloudflare.Workers.WorkerEnvironment;
    const layerApp = RelayRuntime.layerRelayHttpApp(env.CF_VERSION_METADATA).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerHostRequestRateLimiter,
          layerAgentActivityPublishRateLimiter,
          layerConnectProofRateLimiter,
          layerHookRateLimiter,
          layerMobileTelemetry,
        ),
      ),
      Layer.provide(layerRuntime),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      apnsDeliveryQueue,
      {
        batchSize: 10,
        maxRetries: 5,
        maxWaitTime: "5 seconds",
        retryDelay: "30 seconds",
        deadLetterQueue: apnsDeliveryDeadLetterQueue.queueName as unknown as string,
      },
      (stream) =>
        Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (deliveries) =>
          deliveries.processBatch(stream),
        ).pipe(Effect.provide(layerRuntime)),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      fcmDeliveryQueue,
      {
        // Larger batches put a device's bursts of jobs together so stale ones can be skipped.
        batchSize: 100,
        maxRetries: 5,
        maxWaitTime: "1 second",
        retryDelay: "30 seconds",
        deadLetterQueue: fcmDeliveryDeadLetterQueue.queueName as unknown as string,
      },
      (stream) => FcmDeliveryQueueConsumer.processBatch(stream).pipe(Effect.provide(layerRuntime)),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      tunnelReleaseQueue,
      {
        batchSize: 20,
        // Each consumer deletes ~3 tunnels a second; three keep Cloudflare calls well under the
        // account limit while one sweep's 500 jobs drain in about a minute.
        maxConcurrency: 3,
        maxRetries: ManagedEndpointReleaseQueue.RELEASE_MAX_RETRIES,
        maxWaitTime: "5 seconds",
        retryDelay: "60 seconds",
        deadLetterQueue: tunnelReleaseDeadLetterQueue,
      },
      (stream) =>
        ManagedEndpointReleaseQueue.processBatch(stream).pipe(Effect.provide(layerRuntime)),
    );

    // Tunnel cleanup lists a little every minute: deletions follow the 5 minute grace closely and
    // each sweep stays short.
    yield* Cloudflare.Workers.cron("* * * * *", () =>
      RelayRuntime.runRelayCronTunnelReaper.pipe(
        Effect.withSpan("relay.cron.tunnel_reaper"),
        Observability.withSchemaErrorSpanAttributes,
        Effect.provide(layerRuntime),
      ),
    );

    yield* Cloudflare.Workers.cron("*/5 * * * *", () =>
      Effect.all(
        [
          RelayRuntime.runRelayCronPrune,
          RelayRuntime.runRelayCronAccountDeletions,
          Effect.gen(function* () {
            if (!hyperdriveAnalytics) return;
            yield* DatabaseHealth.sample({
              planetscale: planetscaleMetrics ? yield* planetscaleMetrics : undefined,
              hyperdrive: hyperdriveAnalytics,
            });
          }).pipe(Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext)),
          RelayRuntime.runRelayCronIdleLiveActivities,
        ],
        { concurrency: 5, discard: true },
      ).pipe(
        Effect.withSpan("relay.cron.prune_expired_state"),
        Observability.withSchemaErrorSpanAttributes,
        Effect.provide(layerRuntime),
      ),
    );

    // Tags every request span with the deployed version, so errors split cleanly across deploys.
    const fetch = RelayRuntime.makeRelayHttpEffect(layerApp).pipe(
      Effect.map((handle) =>
        Effect.flatMap(versionMetadata, ({ id, tag }) =>
          handle.pipe(
            Effect.annotateSpans({
              "cloudflare.script_version.id": id,
              "cloudflare.script_version.tag": tag,
            }),
            Effect.provideService(RelayHttpApi.VersionMetadata, env.CF_VERSION_METADATA),
            withGmackoTelemetry(gmackoTelemetrySettings(env)),
          ),
        ),
      ),
    );

    return { fetch };
  }).pipe(
    Effect.provide(
      Layer.empty.pipe(
        Layer.provideMerge(Cloudflare.Hyperdrive.ConnectBinding),
        Layer.provideMerge(Cloudflare.Workers.CronEventSourceLive),
        Layer.provideMerge(Cloudflare.Queues.WriteQueueBinding),
        Layer.provideMerge(Cloudflare.Queues.EventSourceLive),
        Layer.provideMerge(ManagedTunnelBinding.ManagedTunnelBinding),
        Layer.provideMerge(Cloudflare.DNS.ReadWriteDnsHttp),
        Layer.provideMerge(Cloudflare.Workers.RateLimitBinding),
        Layer.provideMerge(Cloudflare.Workers.VersionMetadataBinding),
        Layer.provideMerge(Cloudflare.R2.ReadBucketBinding),
        Layer.provideMerge(Cloudflare.Email.SendBinding),
        Layer.provideMerge(HookInboxObject.layer),
        Layer.provideMerge(
          HistoryMirrorObject.layer.pipe(Layer.provide(Cloudflare.R2.ReadWriteBucketBinding)),
        ),
        // Disable the duplicate runtime span; ours applies route/header/token redaction and rejects sender traceparent.
        Layer.provideMerge(
          Alchemy.Telemetry.layer(Layer.succeed(HttpMiddleware.TracerDisabledWhen)(() => true)),
        ),
        Layer.provideMerge(Layer.unwrap(Effect.map(RelayObservability, relayWorkerTelemetry))),
      ),
    ),
  ),
);

export default layer;
