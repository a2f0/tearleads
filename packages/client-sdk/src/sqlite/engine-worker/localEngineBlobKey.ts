const LOCAL_ENGINE_BLOB_KEY_HKDF_SALT = new TextEncoder().encode(
  "tearleads.engine-worker.local-blob-key.hkdf-salt.v1",
);

/**
 * Derives a deterministic 32-byte AES-256-GCM local blob encryption key from a
 * vault's database key and scope key via HKDF-SHA256. Shared across worker and
 * remote native engine hosts so both stay bound to identical domain separation.
 */
export async function deriveLocalEngineBlobKey(
  key: string,
  scopeKey: string,
): Promise<Uint8Array> {
  const keyBytes = new TextEncoder().encode(key);
  try {
    const baseKey = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      "HKDF",
      false,
      ["deriveBits"],
    );
    const info = new TextEncoder().encode(
      `tearleads.engine-worker.local-blob-key.v1:${scopeKey}`,
    );
    const bits = await crypto.subtle.deriveBits(
      {
        hash: "SHA-256",
        info,
        name: "HKDF",
        salt: LOCAL_ENGINE_BLOB_KEY_HKDF_SALT,
      },
      baseKey,
      256,
    );
    return new Uint8Array(bits);
  } finally {
    keyBytes.fill(0);
  }
}
