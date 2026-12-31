import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import { gcm } from "@noble/ciphers/aes.js";
import { x25519, ed25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, hexToBytes, concatBytes } from "@noble/hashes/utils";
import type {
  HistoryMirrorPolicy,
  HistoryMirrorRecord,
  HistoryMirrorRead,
} from "@t3tools/contracts/historyMirror";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

export interface HistoryAudience {
  readonly environmentId: EnvironmentId;
  readonly owner: string;
  readonly hostKey: string;
}

const scope = (audience: HistoryAudience) => [
  audience.environmentId,
  audience.owner,
  audience.hostKey.trim(),
];

export function approvalPrefix(audience: HistoryAudience) {
  return bytesToHex(sha256(encode(scope(audience)))) + ".";
}
export function historyDevice(seed: Uint8Array, audience: HistoryAudience) {
  if (seed.length !== 32) throw new Error("Invalid history device.");
  const salt = sha256(encode(scope(audience)));
  const privateKey = hkdf(sha256, seed, salt, "t3-history-reader-v1", 32);
  const proof = hkdf(sha256, seed, salt, "t3-history-access-v1", 32);
  return {
    device:
      bytesToHex(x25519.getPublicKey(privateKey)) + "." + bytesToHex(ed25519.getPublicKey(proof)),
    sign: (payload: Uint8Array) => bytesToHex(ed25519.sign(payload, proof)),
    privateKey,
  };
}

export const historyKey = (root: Uint8Array, audience: HistoryAudience, epoch: string) =>
  hkdf(sha256, root, sha256(encode(scope(audience))), "t3-history-data-v1/" + epoch, 32);

export const historyBlobId = (
  key: Uint8Array,
  record: Pick<HistoryMirrorRecord, "kind" | "id" | "revision" | "threadId">,
  payload: string,
) =>
  bytesToHex(
    hmac(
      sha256,
      key,
      encode([
        "t3-history-blob-v1",
        record.threadId,
        record.kind,
        record.id,
        record.revision,
        payload,
      ]),
    ),
  );

const wrap = (secret: Uint8Array, recipient: Uint8Array, nonce: Uint8Array, ad: Uint8Array) =>
  gcm(
    hkdf(sha256, x25519.getSharedSecret(secret, recipient), sha256(ad), "t3-history-wrap-v1", 32),
    nonce,
    ad,
  );

export function historyPolicy(
  root: Uint8Array,
  audience: HistoryAudience,
  devices: readonly string[],
  previous: readonly string[],
): HistoryMirrorPolicy {
  const epoch = bytesToHex(crypto.getRandomValues(new Uint8Array(18)));
  const keys = encode(
    [...previous, epoch].map((id) => [id, bytesToHex(historyKey(root, audience, id))]),
  );
  return {
    epoch,
    owner: audience.owner,
    hostKey: audience.hostKey,
    grants: devices.map((device) => {
      const ephemeral = crypto.getRandomValues(new Uint8Array(32));
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const ad = encode([...scope(audience), device, epoch]);
      const sealed = wrap(ephemeral, hexToBytes(device.slice(0, 64)), nonce, ad).encrypt(keys);
      return {
        device,
        sealed: bytesToHex(concatBytes(x25519.getPublicKey(ephemeral), nonce, sealed)),
      };
    }),
  };
}

export function openHistoryGrant(
  seed: Uint8Array,
  audience: HistoryAudience,
  grant: HistoryMirrorPolicy["grants"][number],
  epoch: string,
) {
  const { device, privateKey } = historyDevice(seed, audience);
  if (grant.device !== device) throw new Error("History access denied.");
  const bytes = hexToBytes(grant.sealed);
  const ad = encode([...scope(audience), device, epoch]);
  const plaintext = wrap(privateKey, bytes.subarray(0, 32), bytes.subarray(32, 44), ad).decrypt(
    bytes.subarray(44),
  );
  const keys: Array<[string, string]> = JSON.parse(new TextDecoder().decode(plaintext));
  return new Map(keys.map(([id, key]) => [id, hexToBytes(key)]));
}

// Hermes has no SubtleCrypto. This reads the publisher's Web Crypto AES-GCM wire format.
export function readHistoryContent(
  key: Uint8Array,
  environmentId: EnvironmentId,
  record: HistoryMirrorRecord,
  sealed: string,
  blob = false,
) {
  const bytes = Result.getOrThrow(Base64.decode(sealed));
  const ad = encode([
    environmentId,
    record.threadId,
    record.kind,
    record.id,
    record.revision,
    ...(blob ? ["output"] : []),
  ]);
  const opened = gcm(key, bytes.subarray(0, 12), ad).decrypt(bytes.subarray(12));
  return new TextDecoder().decode(opened);
}

const readBytes = (audience: HistoryAudience, request: Omit<HistoryMirrorRead, "proof">) =>
  encode([
    "t3-history-read-v1",
    ...scope(audience),
    request.device,
    request.after,
    request.before,
    request.threadId,
    request.blob,
    request.issuedAt,
    request.nonce,
  ]);

export function historyRead(
  seed: Uint8Array,
  audience: HistoryAudience,
  request: Pick<HistoryMirrorRead, "after" | "before" | "threadId" | "blob">,
  random: Uint8Array,
  issuedAt: number,
): HistoryMirrorRead {
  const { device, sign } = historyDevice(seed, audience);
  const body = { ...request, device, issuedAt, nonce: bytesToHex(random) };
  return { ...body, proof: sign(readBytes(audience, body)) };
}

export function verifyHistoryRead(audience: HistoryAudience, request: HistoryMirrorRead) {
  try {
    return ed25519.verify(
      hexToBytes(request.proof),
      readBytes(audience, request),
      hexToBytes(request.device.slice(65)),
      { zip215: false },
    );
  } catch {
    return false;
  }
}
