import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type HistoryMirrorRecord } from "@t3tools/contracts/historyMirror";

const NONCE_BYTES = 12;
// The server compiles without the DOM library, which is what names `CryptoKey` globally.
type HistoryMirrorKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

type RecordIdentity = Pick<HistoryMirrorRecord, "kind" | "id" | "threadId" | "revision">;

// Authenticated but not encrypted, so a mirror cannot pass one record off as another.
const identityBytes = (environmentId: EnvironmentId, record: RecordIdentity, blob = false) =>
  new TextEncoder().encode(
    JSON.stringify([
      environmentId,
      record.threadId,
      record.kind,
      record.id,
      record.revision,
      ...(blob ? ["output"] : []),
    ]),
  );

export const importHistoryMirrorKey = (bytes: Uint8Array) =>
  crypto.subtle.importKey("raw", new Uint8Array(bytes), "AES-GCM", false, ["encrypt", "decrypt"]);

/** AES-256-GCM as base64 of the nonce followed by the ciphertext and tag. */
export async function sealHistoryMirrorContent(
  key: HistoryMirrorKey,
  environmentId: EnvironmentId,
  record: RecordIdentity,
  content: string,
  blob = false,
): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: identityBytes(environmentId, record, blob) },
      key,
      new TextEncoder().encode(content),
    ),
  );
  const bytes = new Uint8Array(NONCE_BYTES + sealed.length);
  bytes.set(nonce);
  bytes.set(sealed, NONCE_BYTES);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

export async function openHistoryMirrorContent(
  key: HistoryMirrorKey,
  environmentId: EnvironmentId,
  record: RecordIdentity,
  sealed: string,
): Promise<string> {
  const bytes = Uint8Array.from(atob(sealed), (character) => character.charCodeAt(0));
  const content = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: bytes.subarray(0, NONCE_BYTES),
      additionalData: identityBytes(environmentId, record),
    },
    key,
    bytes.subarray(NONCE_BYTES),
  );
  return new TextDecoder().decode(content);
}
