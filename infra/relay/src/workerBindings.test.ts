// oxlint-disable effecttsgo/layer-merge-all-with-dependencies -- Alchemy provider helpers expose framework-owned any requirements.
import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { getCompatibility } from "@alchemy.run/cloudflare/Workers/Compatibility";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Planetscale from "@alchemy.run/planetscale";
import { expect, it } from "@effect/vitest";
import * as Alchemy from "alchemy";
import { evalStack } from "alchemy/EvalStack";
import { capturedEnvKeys } from "alchemy/RuntimeContext";
import { inMemoryState } from "alchemy/State";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { configuration } from "../../../scripts/gmacko-relay-package.ts";
import EdgeLive from "./transport/EdgeWorker.ts";
import * as RelayWorker from "./worker.ts";

const dummies = (...names: ReadonlyArray<string>) =>
  Object.fromEntries(names.map((name) => [name, "dummy"]));
const zones = { RELAY_API_ZONE_NAME: "example.test", RELAY_TUNNEL_ZONE_NAME: "example.test" };
const nathan = { ...dummies("OIDC_ISSUER", "OIDC_AUDIENCE"), APNS_ENABLED: "false" };
const database = { RELAY_DATABASE_URL: "postgres://user:dummy@db.example.test:5432/relay" };
const axiom = dummies(
  "AXIOM_TOKEN",
  "AXIOM_API_KEY",
  "PLANETSCALE_METRICS_TOKEN_ID",
  "PLANETSCALE_METRICS_TOKEN",
);
const clerk = {
  ...dummies(
    "CLERK_SECRET_KEY",
    "CLERK_PUBLISHABLE_KEY",
    "CLERK_JWT_AUDIENCE",
    "APNS_TEAM_ID",
    "APNS_KEY_ID",
    "APNS_BUNDLE_ID",
    "APNS_PRIVATE_KEY",
  ),
  APNS_ENVIRONMENT: "sandbox",
};
const everySetting = {
  ...nathan,
  ...database,
  ...clerk,
  ...dummies(
    "OIDC_ALLOWED_SUBJECT",
    "CLERK_WEBHOOK_SIGNING_SECRET",
    "FCM_SERVICE_ACCOUNT",
    "T3CHAT_LINK_SECRET",
    "T3CHAT_URL",
    "RELAY_DATABASE_ACCESS_CLIENT_ID",
    "RELAY_DATABASE_ACCESS_CLIENT_SECRET",
    "RELAY_DATABASE_ACCESS_HOST",
  ),
  RELAY_DOMAIN: "relay.example.test",
  RELAY_TUNNEL_ZONE_NAME: "tunnels.example.test",
  APNS_ENABLED: "true",
  RELAY_MANAGED_ENDPOINT_PROVIDER: "t3_relay",
  RELAY_TUNNEL_CLEANUP_MODE: "dry-run",
  RELAY_LEGACY_TUNNEL_CLEANUP_MODE: "dry-run",
  RELAY_LEGACY_TUNNEL_GRACE_MINUTES: "10",
};

// Alchemy names the Worker's bindings while it plans, before it contacts any provider.
const bindingNames = (stage: string, settings: Record<string, string>) =>
  // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- evalStack provides the stack services its type still asks for
  evalStack(
    Alchemy.Stack(
      "T3CodeRelay",
      {
        providers: Layer.mergeAll(
          Cloudflare.providers(),
          Drizzle.providers(),
          Axiom.providers(),
          Planetscale.providers(),
        ),
        state: inMemoryState(),
      },
      RelayWorker.Api.pipe(
        Effect.provide(RelayWorker.layer.pipe(Layer.provideMerge(EdgeLive))),
        Effect.provideService(
          Cloudflare.CloudflareEnvironment,
          Effect.succeed({ accountId: "dummy" } as never),
        ),
      ),
    ),
    ({ resources, bindings }) =>
      Effect.succeed([
        ...capturedEnvKeys(resources.Api),
        ...bindings.Api!.flatMap(({ data }) =>
          (data.bindings ?? []).map(({ name }: { name: string }) => name),
        ),
      ]),
    { stage },
  ).pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ ...zones, ...settings }))),
    Effect.orDie,
  ) as Effect.Effect<Array<string>>;

it.live("the package lists every binding the relay Worker can have", () =>
  Effect.gen(function* () {
    const relays = yield* Effect.all(
      ["prod", "staging"].flatMap((stage) => [
        bindingNames(stage, { ...nathan, ...database }),
        bindingNames(stage, { ...clerk, ...database }),
        bindingNames(stage, { ...nathan, ...axiom }),
        bindingNames(stage, everySetting),
        bindingNames(stage, {
          ...nathan,
          ...database,
          RELAY_DOMAIN: "relay.gmac.io",
          RELAY_TUNNEL_ZONE_NAME: "gmacko.com",
          RELAY_BLDER_TUNNEL_ZONE_ID: "dummy",
        }),
      ]),
    );
    const always = relays.reduce((left, right) => left.filter((name) => right.includes(name)));
    const sometimes = new Set(relays.flat().filter((name) => !always.includes(name)));
    // Alchemy adds its own while uploading.
    const required = Object.keys(configuration.requiredBindings).filter(
      (name) => !name.startsWith("ALCHEMY_"),
    );
    expect(always.sort()).toEqual(required.sort());
    // Read straight from `env`, which planning can't see.
    const byHand = ["RELAY_DATAFLARE_TRACES_URL", "RELAY_DATAFLARE_KEY", "RELAY_KVWN_DSN"];
    expect([...sometimes, ...byHand].sort()).toEqual(
      Object.keys(configuration.optionalBindings).sort(),
    );
  }),
);

it("the package lists every compatibility flag the relay Worker gets", () => {
  const { compatibility } = configuration;
  expect(getCompatibility({ main: "worker.ts", compatibility })).toEqual(compatibility);
});
