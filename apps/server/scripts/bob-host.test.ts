import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { assert, it } from "@effect/vitest";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { resolveProviderInstanceEnabled, ServerSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestConsole from "effect/testing/TestConsole";
import { openStartupBrowser } from "../src/serverRuntimeStartup.ts";
import * as EnvironmentAuth from "../src/auth/EnvironmentAuth.ts";
import * as AuthHttp from "../src/auth/http.ts";
import * as ServerConfig from "../src/config.ts";
import * as Bob from "../src/coordination/BobCoordination.ts";
import * as Admission from "../src/coordination/ExecutionAdmission.ts";
import * as Http from "../src/coordination/http.ts";
import * as ThreadLaunch from "../src/orchestration-v2/ThreadLaunchService.ts";
import * as McpToolkitSupport from "../testkit/McpToolkitSupport.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as Settings from "../src/serverSettings.ts";
import * as ExternalLauncher from "../src/process/externalLauncher.ts";
import { deriveProviderInstanceConfigMap } from "../src/provider/ProviderInstanceRegistryHydration.ts";
import { hostLayer, prepareHost } from "./bob-host.ts";

const decodeSettings = Schema.decodeEffect(Schema.fromJsonString(ServerSettings));

class PrivateApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.execution) {}

it.live("reopens and restores the pinned private origin without launching or pairing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "bob-host-" }));
    const home = path.join(root, "host");
    const snapshot = path.join(root, "snapshot");
    const binding = {
      repository: "fixture/demo",
      subject: "bob",
      team: "test",
      workspace: "disposable",
      issueProject: "demo",
    };
    const { pins, config } = yield* prepareHost(home, binding);
    assert.isTrue(Exit.isFailure(yield* Effect.exit(prepareHost(home, binding))));
    const settings = yield* decodeSettings(yield* fs.readFileString(config.settingsPath));
    const instances = deriveProviderInstanceConfigMap(settings);
    assert.deepEqual(
      Object.entries(instances)
        .filter(([, entry]) => resolveProviderInstanceEnabled(entry))
        .map(([id]) => id),
      ["devReplay"],
    );
    assert.match(pins.transcriptDigest, /^[a-f0-9]{64}$/);
    yield* fs.copy(home, snapshot);
    const pinsPath = path.join(home, "pins.json");
    const saved = yield* fs.readFileString(pinsPath);
    yield* fs.writeFileString(pinsPath, saved.replace(pins.transcriptDigest, "changed"));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(prepareHost(home))));
    yield* fs.writeFileString(pinsPath, saved);
    const verify = Effect.gen(function* () {
      const current = yield* prepareHost(home);
      assert.deepEqual(current.pins, pins);
      const privateConfig = {
        ...current.config,
        mode: "desktop",
        noBrowser: true,
        host: "127.0.0.1",
      } as const;
      const base = McpToolkitSupport.makeMcpTestBaseLayer({
        baseDir: current.cwd,
        databaseLayer: SqlitePersistence.layerFromPath(current.config.dbPath).pipe(
          Layer.provide(NodeServices.layer),
        ),
      });
      const threads = ThreadLaunch.layer.pipe(Layer.provideMerge(base));
      const runtime = Layer.mergeAll(Admission.layer, AuthHttp.layerAuthenticatedAuth).pipe(
        Layer.provide(Settings.layer),
        Layer.provide(Bob.configurationLayer),
        Layer.provideMerge(EnvironmentAuth.layerRuntime),
        Layer.provideMerge(ServerConfig.layer(privateConfig)),
        Layer.provide(threads),
      );
      const routes = HttpApiBuilder.layer(PrivateApi).pipe(Layer.provide(Http.layer));
      const services = yield* Layer.build(
        HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.provideMerge(runtime),
          Layer.provideMerge(NodeHttpServer.layerTest),
        ),
      );
      const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
      const client = Context.get(services, HttpClient.HttpClient);
      const sql = Context.get(services, SqlClient.SqlClient);
      const issue = (subject: string) =>
        auth.issueSession({
          subject,
          scopes: ["orchestration:read", "orchestration:operate"],
          ttl: Duration.minutes(1),
        });
      yield* openStartupBrowser.pipe(
        Effect.provideService(EnvironmentAuth.EnvironmentAuth, auth),
        Effect.provideService(ServerConfig.ServerConfig, privateConfig),
        Effect.provide(ExternalLauncher.layer),
      );
      const owner = yield* issue(binding.subject);
      const other = yield* issue("other");
      const post = Effect.fnUntraced(function* (
        route: string,
        body: unknown,
        token: string,
        store = pins.storeId,
      ) {
        const res = yield* client.execute(
          HttpClientRequest.post("/api/v1/" + route).pipe(
            HttpClientRequest.bodyJsonUnsafe(body),
            HttpClientRequest.bearerToken(token),
            HttpClientRequest.setHeader("x-bob-store-id", store),
          ),
        );
        return { status: res.status, store: res.headers["x-bob-store-id"], data: yield* res.json };
      });
      const capabilities = yield* post(
        "coordination/capabilities/query",
        { contractVersion: "1" },
        owner.token,
      );
      assert.equal(capabilities.status, 200);
      assert.equal(capabilities.store, pins.storeId);
      assert.propertyVal(capabilities.data, "durableExecutionAdmission", true);
      const input = {
        contractVersion: "1",
        environmentId: pins.target.environmentId,
        target: pins.target,
        executionProfileId: "planner",
      };
      const route = "execution/profiles/query";
      const profile = yield* post(route, input, owner.token);
      assert.deepEqual(profile.data, {
        ...input,
        storeId: pins.storeId,
        policyDigest: pins.policyDigest,
        enforced: true,
        publication: "disabled",
      });
      assert.equal((yield* post(route, input, other.token)).status, 403);
      assert.equal(
        (yield* post(
          route,
          {
            ...input,
            target: {
              ...pins.target,
              repository: { integrationId: "forgejo", repositoryId: "fixture/other" },
            },
          },
          owner.token,
        )).status,
        403,
      );
      assert.equal((yield* post(route, input, owner.token, "other")).status, 409);
      yield* auth.revokeSession(owner.sessionId);
      yield* auth.revokeSession(other.sessionId);
      assert.equal((yield* post(route, input, owner.token)).status, 401);
      const logs = JSON.stringify(yield* TestConsole.logLines);
      assert.isFalse(
        logs.includes(owner.token) ||
          logs.includes(other.token) ||
          /pairingUrl|[?&#]token=|Authorization: Bearer/i.test(logs),
      );
      assert.lengthOf(yield* auth.listPairingLinks(), 0);
      assert.lengthOf(yield* sql`SELECT request_id FROM bob_execution_admissions`, 0);
    }).pipe(Effect.scoped);
    yield* verify;
    yield* verify;
    // Keep the original project and environment, but replace just the admission identity.
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE bob_execution_store SET id='replacement'`;
    }).pipe(Effect.provide(SqlitePersistence.layerFromPath(config.dbPath)));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(prepareHost(home))));
    yield* fs.writeFileString(config.dbPath, "");
    assert.isTrue(Exit.isFailure(yield* Effect.exit(prepareHost(home))));
    assert.equal((yield* fs.stat(config.dbPath)).size, 0n);
    yield* fs.remove(home, { recursive: true });
    yield* fs.copy(snapshot, home);
    yield* verify;
    yield* fs.remove(home, { recursive: true });
    assert.isFalse(yield* fs.exists(home));
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(hostLayer, TestConsole.layer))),
);
