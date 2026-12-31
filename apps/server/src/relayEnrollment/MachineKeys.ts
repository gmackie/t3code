import { RelayEnrollmentError } from "@t3tools/contracts/relayEnrollment";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Jwk from "effect/jose/Jwk";
import * as Jws from "effect/jose/Jws";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as MachineKeyStore from "./MachineKeyStore.ts";
import type { RelayStage } from "./relaySites.ts";

export type MachineKeyAlgorithm = "EdDSA" | "ES256";

export interface MachineKey {
  readonly kid: string;
  readonly algorithm: MachineKeyAlgorithm;
  readonly publicKey: string;
}

/** Names the stage and the algorithm, so a key can't be presented as another kind or elsewhere. */
export const machineKeyIdInput = (
  stage: RelayStage,
  algorithm: MachineKeyAlgorithm,
  publicKey: string,
) => `relay-machine/v2\n${stage}\n${algorithm}\n${publicKey}`;

/**
 * Makes this machine's keys and signs with them. It never returns a private key: a Secure Enclave
 * key can't be exported, so callers must not come to depend on having one.
 */
export class MachineKeys extends Context.Service<
  MachineKeys,
  {
    /** Whether a key made by `create` is held by hardware that never gives it out. */
    readonly createsHardwareBound: boolean;
    /** The same for one existing key, which may predate a move to such hardware. */
    readonly isHardwareBound: (kid: string) => Effect.Effect<boolean, RelayEnrollmentError>;
    readonly create: (stage: RelayStage) => Effect.Effect<MachineKey, RelayEnrollmentError>;
    /**
     * A compact JWS whose header is exactly the key's algorithm, `typ` and `kid`. Redacted, because
     * spans keep what a function returns and a signature is a credential until it expires.
     */
    readonly sign: (
      kid: string,
      typ: string,
      claims: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<Redacted.Redacted<string>, RelayEnrollmentError>;
    readonly remove: (kid: string) => Effect.Effect<void, RelayEnrollmentError>;
  }
>()("t3/relayEnrollment/MachineKeys") {}

const fail = (reason: RelayEnrollmentError["reason"]) => new RelayEnrollmentError({ reason });

const makeEd25519 = Effect.gen(function* () {
  const store = yield* MachineKeyStore.MachineKeyStore;
  const signature = yield* Signature.Signature;
  const digest = yield* Digest.Digest;

  const create = Effect.fn("MachineKeys.create")(function* (stage: RelayStage) {
    const { privateKey, publicKey } = yield* Jwk.generateKeyPair({ algorithm: "EdDSA" }).pipe(
      Effect.flatMap((pair) =>
        Jwk.importPrivate(pair.privateKey, "EdDSA").pipe(
          Effect.flatMap((key) => Jwk.exportPkcs8(key, { format: "pem" })),
          Effect.map((pem) => ({ privateKey: pem, publicKey: pair.publicKey })),
        ),
      ),
      Effect.provideService(Signature.Signature, signature),
      Effect.mapError(() => fail("unavailable")),
    );
    if (publicKey.kty !== "OKP") return yield* fail("unavailable");
    const kid = yield* digest
      .digestHex(
        Digest.sha256,
        new TextEncoder().encode(machineKeyIdInput(stage, "EdDSA", publicKey.x)),
      )
      .pipe(Effect.mapError(() => fail("unavailable")));
    yield* store.set(kid, privateKey);
    return { kid, algorithm: "EdDSA", publicKey: publicKey.x } satisfies MachineKey;
  });

  const sign = Effect.fn("MachineKeys.sign")(function* (
    kid: string,
    typ: string,
    claims: Readonly<Record<string, unknown>>,
  ) {
    const stored = yield* store.get(kid);
    if (Option.isNone(stored)) return yield* fail("keyMissing");
    return yield* Jwk.importPkcs8(stored.value, "EdDSA").pipe(
      Effect.flatMap((key) =>
        Jws.sign(new TextEncoder().encode(JSON.stringify(claims)), key, { typ, kid }),
      ),
      Effect.provideService(Signature.Signature, signature),
      Effect.mapError(() => fail("storage")),
    );
  });

  // A credential store hands the key to other programs running as the same user.
  return MachineKeys.of({
    createsHardwareBound: false,
    isHardwareBound: Effect.fn("MachineKeys.isHardwareBound")(() => Effect.succeed(false)),
    create,
    sign,
    remove: store.remove,
  });
});

export const layer = Layer.effect(MachineKeys, makeEd25519);
