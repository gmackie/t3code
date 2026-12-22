import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

const account = "29d4ed56ca230e900e822109d233ef00101a5283a5a33301ce8f71d49d0f00f8";
const script = "b590bef312881a184183a105fab4b5f965fc36545a41c9aec286ff967a907868";
const store = "8d097792e591972c570172b5dff49d0fc6ff90b4ea6a2b21fd5acd8916e3cb6c";
const editor = "7e79ec33834341f28dd431ab73884400";
const metadata = "da1261c3d38544a4bba805b22566f8b6";
const hour = 3_600_000;

class AccessError extends Schema.TaggedError<AccessError>()("RelayAccessError", {
  message: Schema.String,
}) {}
export const refuse = (message: string) => new AccessError({ message });

const fingerprint = Effect.fn("relay.fingerprint")(function* (value: string) {
  const digest = yield* Digest.Digest;
  return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(value));
});

const id = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/));
const Active = Schema.Struct({ id, status: Schema.Literal("active") });
export const Details = Schema.Struct({
  ...Active.fields,
  issued_on: Schema.optional(Schema.String),
  expires_on: Schema.NullishOr(Schema.String),
  policies: Schema.Array(
    Schema.Struct({
      effect: Schema.Literal("allow"),
      permission_groups: Schema.Tuple([Schema.Struct({ id })]),
      resources: Schema.Record(
        Schema.String,
        Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.String)]),
      ),
    }),
  ),
});

const allow = (permission: string, accountId: string, workerId?: string) => ({
  effect: "allow" as const,
  permission_groups: [{ id: permission }] as const,
  resources: {
    [`com.cloudflare.api.account.${accountId}`]: workerId
      ? { [`com.cloudflare.edge.worker.script.${workerId}`]: "*" }
      : "*",
  },
});

// Alchemy lists account-level custom domains and reads the state store's settings.
// The sole write grant is nested under the immutable script tag, never the name.
const releasePolicies = (accountId: string, workerId: string, readOnly: boolean) => [
  ...(readOnly ? [] : [allow(editor, accountId, workerId)]),
  allow(metadata, accountId),
];

export const validateGrant = Effect.fn("relay.validateGrant")(function* (
  details: typeof Details.Type,
  verifiedId: string,
  accountId: string,
  workerId: string,
  readOnly: boolean,
) {
  const expected = releasePolicies(accountId, workerId, readOnly);
  if (
    details.id !== verifiedId ||
    details.policies.length !== expected.length ||
    !expected.every((grant) =>
      details.policies.some(
        (p) =>
          grant.permission_groups[0].id === p.permission_groups[0].id &&
          Equal.equals(grant.resources, p.resources),
      ),
    )
  )
    return yield* refuse("Unexpected Cloudflare token scope");
  const now = yield* Clock.currentTimeMillis;
  const issued = Date.parse(details.issued_on ?? "");
  const expires = Date.parse(details.expires_on ?? "");
  if (!(issued <= now && expires - issued <= hour && expires - now >= 600_000))
    return yield* refuse(
      "Use a one-hour or shorter release token with at least ten minutes remaining",
    );
});

export const checkTarget = Effect.fn("relay.checkTarget")(function* (
  accountId: string,
  workerId: string,
) {
  if ((yield* fingerprint(accountId)) !== account || (yield* fingerprint(workerId)) !== script)
    return yield* refuse("Unexpected production account or Worker ID");
});

export const releasePolicy = Effect.fn("relay.releasePolicy")(function* (
  accountId: string,
  workerId: string,
  readOnly: boolean,
) {
  yield* checkTarget(accountId, workerId);
  const now = yield* Clock.currentTimeMillis;
  return {
    name: `gmackonnect-relay-${now}`,
    expires_on: DateTime.formatIso(DateTime.makeUnsafe(now + hour)),
    policies: releasePolicies(accountId, workerId, readOnly),
  };
});

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const read = <S extends Schema.Codec<unknown, unknown>>(schema: S, text: string, label: string) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(
    Effect.mapError(() => refuse(`Invalid ${label}`)),
  );

const Bundle = Schema.Struct({
  writer: Schema.String.check(Schema.isPattern(/^[^\s]+$/)),
  details: Details,
  reporting: Schema.optional(Schema.String.check(Schema.isPattern(/^[^\s{}]+$/))),
});

export const relayAccess = Effect.fn("relay.access")(function* (
  input: Redacted.Redacted<string>,
  accountId: string,
  workerName: string,
  scratch: string,
  mode: "deploy" | "preflight" | "retry",
) {
  if ((yield* fingerprint(accountId)) !== account || !/^[a-z0-9_-]+$/i.test(workerName))
    return yield* refuse("Unexpected production target");
  const bundle = yield* read(Bundle, Redacted.value(input), "release credentials on stdin");
  if (bundle.reporting?.trim() === bundle.writer)
    return yield* refuse("Require separate reporting credentials");
  if (mode !== "preflight" && !bundle.reporting)
    return yield* refuse("Missing deployment reporting token");
  const writer = Redacted.make(bundle.writer);
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const get = <S extends Schema.Codec<unknown, unknown>>(
    path: string,
    credential: Redacted.Redacted<string>,
    schema: S,
  ) =>
    client
      .execute(
        HttpClientRequest.get(
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/${path}`,
        ).pipe(HttpClientRequest.bearerToken(credential)),
      )
      .pipe(
        Effect.flatMap((response) => response.text),
        Effect.timeout("30 seconds"),
        Effect.mapError(() => refuse(`Cloudflare refused the ${path.split("/")[0]} access check`)),
        Effect.flatMap((body) =>
          read(
            Schema.Struct({ success: Schema.Literal(true), result: Schema.Unknown }),
            body,
            "Cloudflare access response",
          ),
        ),
        Effect.flatMap((response) =>
          Schema.decodeUnknownEffect(schema)(response.result).pipe(
            Effect.mapError(() => refuse("Unexpected Cloudflare resource or token policy")),
          ),
        ),
      );
  const active = yield* get("tokens/verify", writer, Active);
  const scripts = yield* get(
    "workers/scripts",
    writer,
    Schema.Array(Schema.Struct({ id: Schema.String, tag: Schema.optional(Schema.String) })),
  );
  const matches = scripts.filter((item) => item.id === workerName);
  const tag = matches[0]?.tag;
  if (matches.length !== 1 || !tag) return yield* refuse("Missing production Worker");
  yield* checkTarget(accountId, tag);
  yield* validateGrant(bundle.details, active.id, accountId, tag, mode === "retry");
  yield* get("workers/scripts/alchemy-state-store/settings", writer, Schema.Unknown);
  if (mode !== "retry") {
    // The provider treats a failed domain lookup as an unattached domain after upload.
    yield* get(
      `workers/domains?service=${workerName}`,
      writer,
      Schema.Tuple([
        Schema.Struct({
          id: Schema.NonEmptyString,
          zone_id: Schema.NonEmptyString,
          service: Schema.Literal(workerName),
          hostname: Schema.Literal("relay.gmac.io"),
          environment: Schema.Literal("production"),
          enabled: Schema.Literal(true),
          previews_enabled: Schema.Literal(false),
        }),
      ]),
    );
    yield* get("workers/durable_objects/namespaces", writer, Schema.Array(Schema.Unknown));
    for (const suffix of ["settings", "schedules", "subdomain"]) {
      yield* get(`workers/scripts/${workerName}/${suffix}`, writer, Schema.Unknown);
    }
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const cachePath = "profiles/default/state-stores/cloudflare.json";
  const cache = yield* read(
    Schema.Struct({
      stores: Schema.Struct({
        "alchemy-state-store": Schema.Struct({
          accountId: Schema.Literal(accountId),
          url: Schema.String,
          authToken: Schema.NonEmptyString,
        }),
      }),
    }),
    yield* fs.readFileString(path.join(home, ".alchemy", cachePath)),
    "state credentials",
  );
  const url = cache.stores["alchemy-state-store"].url;
  if ((yield* fingerprint(url)) !== store) return yield* refuse("Unexpected Alchemy state store");
  const alchemyHome = path.join(scratch, "alchemy-home");
  const file = path.join(alchemyHome, cachePath);
  yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 });
  yield* fs.writeFileString(
    file,
    yield* encode(cache).pipe(Effect.mapError(() => refuse("Invalid state credentials"))),
    { flag: "wx", mode: 0o600 },
  );
  const env = yield* HostProcess.Environment;
  const settings: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (
      value !== undefined &&
      /^(PATH$|RELAY_|APNS_|OIDC_|CLERK_|FCM_SERVICE_ACCOUNT$|T3CHAT_|AXIOM_|PLANETSCALE_)/.test(
        key,
      )
    )
      settings[key] = value;
  }
  return {
    deployments: () =>
      get(
        `workers/scripts/${workerName}/deployments`,
        writer,
        Schema.Struct({
          deployments: Schema.Array(Schema.Unknown),
        }),
      ).pipe(Effect.flatMap(({ deployments }) => encode(deployments))),
    workerId: tag,
    reporting: Redacted.make(bundle.reporting?.trim() ?? ""),
    alchemyEnv: {
      ...settings,
      HOME: home,
      CI: "true",
      ALCHEMY_HOME: alchemyHome,
      CLOUDFLARE_ACCOUNT_ID: accountId,
      CLOUDFLARE_API_TOKEN: Redacted.value(writer),
      CLOUDFLARE_WORKERS_SUBDOMAIN: new URL(url).hostname.split(".")[1]!,
      ALCHEMY_TELEMETRY_DISABLED: "1",
    },
  };
});
