import type { HostPressure } from "@t3tools/contracts/resourceTelemetry";
import { approvalPrefix } from "@t3tools/shared/historyMirrorDevice";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { EnvironmentSigningKey } from "../cloud/environmentKeys.ts";
import { CLOUD_LINK_REVOKED, CLOUD_LINKED_USER_ID, readRelayConnection } from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { makeRelayEnvironmentClient } from "../relay/relayEnvironmentClient.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import { forkParked } from "../serverActivation.ts";
import * as HistoryMirrorPublisher from "./HistoryMirrorPublisher.ts";

const PASS_SPACING = "10 seconds";
const MAX_RETRY_MS = 300_000;

// Disk space is left out: publishing writes nothing on the host.
const isOverloaded = (pressure: HostPressure) =>
  pressure.cpu === "severe" || pressure.memory === "severe" || pressure.io === "severe";

/** Sends batches to the linked relay, one request at a time and only while the host has room. */
const layerRelaySink = Layer.effect(
  HistoryMirrorPublisher.HistoryMirrorSink,
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const httpClient = yield* HttpClient.HttpClient;
    const hostResources = yield* HostResources.HostResources;
    const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
    const environmentId = yield* environment.getEnvironmentId;

    const signing = yield* EnvironmentSigningKey;
    const devices = (yield* Config.String("T3CODE_HISTORY_READERS").pipe(Config.withDefault("")))
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .sort();

    const hostCalm = hostResources.readPressure.pipe(
      Effect.repeat({ while: isOverloaded, schedule: Schedule.spaced("10 seconds") }),
    );
    const connect = Effect.gen(function* () {
      yield* hostCalm;
      const connection = yield* readRelayConnection.pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
      );
      if (connection === null) {
        return yield* new HistoryMirrorPublisher.HistoryMirrorSinkError({ cause: "unlinked" });
      }
      return yield* makeRelayEnvironmentClient(connection).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
    });
    const toSinkError = (cause: unknown) =>
      new HistoryMirrorPublisher.HistoryMirrorSinkError({ cause });

    return HistoryMirrorPublisher.HistoryMirrorSink.of({
      audience: Effect.gen(function* () {
        const owner = yield* secrets.get(CLOUD_LINKED_USER_ID);
        if (Option.isNone(owner) || Option.isSome(yield* secrets.get(CLOUD_LINK_REVOKED))) {
          return yield* new HistoryMirrorPublisher.HistoryMirrorSinkError({ cause: "unlinked" });
        }
        const audience = {
          owner: new TextDecoder().decode(owner.value),
          hostKey: signing.publicKey.trim(),
          environmentId,
        };
        const prefix = approvalPrefix(audience);
        const approved = devices
          .filter((d) => d.startsWith(prefix))
          .map((d) => d.slice(prefix.length))
          .filter((d) => /^[0-9a-f]{64}\.[0-9a-f]{64}$/.test(d));
        return { ...audience, devices: [...new Set(approved)] };
      }).pipe(Effect.mapError(toSinkError)),
      state: connect.pipe(
        Effect.flatMap((client) =>
          client.server
            .historyMirrorState({ params: { environmentId } })
            .pipe(Effect.timeout("30 seconds")),
        ),
        Effect.mapError(toSinkError),
      ),
      upload: Effect.fn("HistoryMirrorSink.upload")(function* (batch) {
        const client = yield* connect;
        yield* client.server
          .publishHistoryMirror({ params: { environmentId }, payload: batch })
          .pipe(Effect.timeout("30 seconds"));
      }, Effect.mapError(toSinkError)),
    });
  }),
);

/** Publishes after thread changes. A burst of changes becomes one pass. */
const sync = Effect.gen(function* () {
  const publisher = yield* HistoryMirrorPublisher.HistoryMirrorPublisher;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const wake = yield* Queue.dropping<void>(1);
  // What changed while the server was down has no event to announce it.
  yield* Queue.offer(wake, undefined);
  yield* forkParked(
    Stream.runForEach(threads.streamDomainEvents, () => Queue.offer(wake, undefined)),
  );

  let failures = 0;
  const pass = Effect.gen(function* () {
    yield* Queue.take(wake);
    if ((yield* readRelayConnection) === null) return;
    yield* publisher.publishPending;
    failures = 0;
    yield* Effect.sleep(PASS_SPACING);
  }).pipe(
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
      failures += 1;
      const retryMs = Math.min(5_000 * 2 ** (failures - 1), MAX_RETRY_MS);
      // One warning per outage; the retries after it are noise.
      const log = failures === 1 ? Effect.logWarning : Effect.logDebug;
      return log("Could not publish history to the mirror", { failures }).pipe(
        Effect.andThen(Effect.sleep(retryMs)),
        Effect.andThen(Queue.offer(wake, undefined)),
      );
    }),
  );
  yield* forkParked(Effect.forever(pass));
});

/** Off unless the host opts in: without it nothing is read, encrypted or sent. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const enabled = yield* Config.Boolean("T3CODE_HISTORY_MIRROR").pipe(
      Config.withDefault(false),
      Effect.orElseSucceed(() => false),
    );
    return enabled
      ? Layer.effectDiscard(sync).pipe(
          Layer.provide(HistoryMirrorPublisher.layer),
          Layer.provide(layerRelaySink),
        )
      : Layer.empty;
  }),
);
