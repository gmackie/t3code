// IndexedDB clones the non-exportable HMAC key. Derive a separate seed for the portable reader.
export async function loadHistorySeed() {
  const generated = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("t3code:history-device", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("keys");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  try {
    const key = await new Promise<CryptoKey>((resolve, reject) => {
      const tx = database.transaction("keys", "readwrite");
      const store = tx.objectStore("keys");
      const read = store.get("device");
      tx.onabort = () => reject(tx.error);
      read.onsuccess = () => {
        if (!read.result) store.add(generated, "device");
      };
      tx.oncomplete = () => resolve(read.result ?? generated);
    });
    return new Uint8Array(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("t3-history-device-v1")),
    );
  } finally {
    database.close();
  }
}
