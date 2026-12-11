import type { LocalKeyPurpose } from "@tearleads/client-sdk";
import type { DatabasePersistenceMode } from "@tearleads/client-sdk/sqlite";
import { createSqliteCipherKeyResolver } from "../db/sqliteCipherKey";
import type { LocalKeyringFactory } from "../local-keyring/localKeyringLockSupport";
import { LOCAL_BLOB_STORE_SCOPE_NAMESPACE } from "../local-keyring/localKeyringScopes";

export interface ResolvedEngineOpenKeys {
  readonly blobKey: Uint8Array;
  readonly key: string;
}

function randomBytes32(): Uint8Array {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return out;
}

function blobKeyPurpose(scopeKey: string): LocalKeyPurpose {
  return `blob-store:${scopeKey}`;
}

async function deriveKeyringBlobKey(
  createLocalKeyring: LocalKeyringFactory,
  scopeKey: string,
): Promise<Uint8Array> {
  const keyring = createLocalKeyring();
  const session = await keyring.getOrCreateSession({
    namespace: LOCAL_BLOB_STORE_SCOPE_NAMESPACE,
  });
  if (!session) {
    throw new Error("Failed to obtain a local keyring session for blobs.");
  }
  try {
    return await session.deriveKey(blobKeyPurpose(scopeKey));
  } finally {
    session.dispose();
  }
}

/**
 * Resolves the database cipher key and 32-byte blob encryption key for opening
 * the host Rust engine. Persistent opens (`opfs-sahpool`) always require the
 * local keyring and fail hard if unavailable; ephemeral in-memory opens without
 * a keyring generate fresh random per-open keys.
 */
export async function resolveAppRuntimeEngineKeys(input: {
  readonly createLocalKeyring: LocalKeyringFactory | undefined;
  readonly persistence: DatabasePersistenceMode;
  readonly scopeKey: string;
}): Promise<ResolvedEngineOpenKeys> {
  const { createLocalKeyring, persistence, scopeKey } = input;
  if (createLocalKeyring) {
    const resolveCipherKey = createSqliteCipherKeyResolver(createLocalKeyring);
    const key = await resolveCipherKey();
    const blobKey = await deriveKeyringBlobKey(createLocalKeyring, scopeKey);
    return { blobKey, key };
  }

  if (persistence === "opfs-sahpool") {
    const failHard = createSqliteCipherKeyResolver(undefined);
    await failHard();
  }

  const ephemeralDbKeyBytes = randomBytes32();
  try {
    return {
      blobKey: randomBytes32(),
      key: bytesToHex(ephemeralDbKeyBytes),
    };
  } finally {
    ephemeralDbKeyBytes.fill(0);
  }
}
