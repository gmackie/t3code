import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const account = "29d4ed56ca230e900e822109d233ef00101a5283a5a33301ce8f71d49d0f00f8";
const script = "b590bef312881a184183a105fab4b5f965fc36545a41c9aec286ff967a907868";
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

const observerPolicies = (accountId: string) => [
  {
    effect: "allow",
    permission_groups: [{ id: metadata }] as const,
    resources: { [`com.cloudflare.api.account.${accountId}`]: "*" },
  },
];

export const validateGrant = Effect.fn("relay.validateGrant")(function* (
  details: typeof Details.Type,
  verifiedId: string,
  accountId: string,
) {
  if (details.id !== verifiedId || !Equal.equals(details.policies, observerPolicies(accountId)))
    return yield* refuse("Expected only Workers Metadata Read access");
  const now = yield* Clock.currentTimeMillis;
  const issued = Date.parse(details.issued_on ?? "");
  const expires = Date.parse(details.expires_on ?? "");
  if (!(issued <= now && expires - issued <= hour && expires - now >= 600_000))
    return yield* refuse(
      "Use a one-hour or shorter release token with at least ten minutes remaining",
    );
});

const checkTarget = Effect.fn("relay.checkTarget")(function* (accountId: string, workerId: string) {
  if ((yield* fingerprint(accountId)) !== account || (yield* fingerprint(workerId)) !== script)
    return yield* refuse("Unexpected production account or Worker ID");
});

export const releasePolicy = Effect.fn("relay.releasePolicy")(function* (
  accountId: string,
  workerId: string,
) {
  yield* checkTarget(accountId, workerId);
  const now = yield* Clock.currentTimeMillis;
  return {
    name: `gmackonnect-relay-${now}`,
    expires_on: DateTime.formatIso(DateTime.makeUnsafe(now + hour)),
    policies: observerPolicies(accountId),
  };
});

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const read = <S extends Schema.Codec<unknown, unknown>>(schema: S, text: string, label: string) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(
    Effect.mapError(() => refuse(`Invalid ${label}`)),
  );

const Bundle = Schema.Struct({
  accountId: id,
  observer: Schema.String.check(Schema.isPattern(/^[^\s]+$/)),
  details: Details,
});
const decodeBundle = Schema.decodeEffect(Schema.fromJsonString(Bundle));

export function productionDomains(workerName: string) {
  const domain = (name: string) =>
    Schema.Struct({
      id: Schema.NonEmptyString,
      zone_id: Schema.NonEmptyString,
      service: Schema.Literal(workerName),
      hostname: Schema.Literal(name),
      environment: Schema.Literal("production"),
      enabled: Schema.Literal(true),
      previews_enabled: Schema.Literal(false),
    });
  const current = domain("relay.blder.bot");
  const previous = domain("relay.gmac.io");
  return Schema.Union([Schema.Tuple([current, previous]), Schema.Tuple([previous, current])]);
}

export const relayAccess = Effect.fn("relay.access")(function* (input: Redacted.Redacted<string>) {
  const bundle = yield* decodeBundle(Redacted.value(input), { onExcessProperty: "error" }).pipe(
    Effect.mapError(() => refuse("Expected only observer credentials on stdin")),
  );
  const accountId = bundle.accountId;
  if ((yield* fingerprint(accountId)) !== account)
    return yield* refuse("Unexpected production account");
  const observer = Redacted.make(bundle.observer);
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const get = <S extends Schema.Codec<unknown, unknown>>(path: string, schema: S) =>
    client
      .execute(
        HttpClientRequest.get(
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/${path}`,
        ).pipe(HttpClientRequest.bearerToken(observer)),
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
  const active = yield* get("tokens/verify", Active);
  yield* validateGrant(bundle.details, active.id, accountId);
  const scripts = yield* get(
    "workers/scripts",
    Schema.Array(Schema.Struct({ id: Schema.String, tag: Schema.optional(Schema.String) })),
  );
  const matches = yield* Effect.filter(scripts, ({ tag }) =>
    tag ? fingerprint(tag).pipe(Effect.map((value) => value === script)) : Effect.succeed(false),
  );
  const workerName = matches[0]?.id;
  if (matches.length !== 1 || !workerName || !/^[a-z0-9_-]+$/i.test(workerName))
    return yield* refuse("Expected the pinned production Worker");
  yield* get(`workers/domains?service=${workerName}`, productionDomains(workerName));
  return {
    workerName,
    accountId,
    deployments: () =>
      get(
        `workers/scripts/${workerName}/deployments`,
        Schema.Struct({ deployments: Schema.Array(Schema.Unknown) }),
      ).pipe(Effect.flatMap(({ deployments }) => encode(deployments))),
  };
});
