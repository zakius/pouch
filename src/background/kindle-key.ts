import type { ScriptConfig } from "../utils/kindle";

// Keep a non-exportable Web Crypto key separate from synced settings, article
// storage (cleared on account changes) and storage.local (visible to content scripts).
interface PairingKey extends ScriptConfig {
  id: string;
  key: CryptoKey;
}

async function transaction<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest<T>,
) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("pouch-kindle", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("keys");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error("Cannot open Kindle key storage"));
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("keys", mode);
      tx.onabort = () => reject(new Error("Cannot access Kindle key storage"));
      const request = work(tx.objectStore("keys"));
      tx.oncomplete = () => resolve(request.result);
    });
  } finally {
    db.close();
  }
}

export async function saveScriptKey(pairing: PairingKey): Promise<void> {
  await transaction("readwrite", (store) => {
    store.clear();
    return store.put(pairing, pairing.id);
  });
}

export async function readScriptKey(
  id: string,
  config: ScriptConfig,
): Promise<CryptoKey | undefined> {
  const saved = await transaction(
    "readonly",
    (store) => store.get(id) as IDBRequest<PairingKey | undefined>,
  );
  if (saved?.url === config.url && saved.property === config.property) return saved.key;
  return undefined;
}

export async function removeScriptKey(id: string): Promise<void> {
  await transaction("readwrite", (store) => store.delete(id));
}
