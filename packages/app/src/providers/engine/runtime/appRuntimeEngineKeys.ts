import type { LocalKeyPurpose, LocalKeyring } from "@tearleads/client-sdk";
import type { DatabasePersistenceMode } from "@tearleads/client-sdk/sqlite";
import type { LocalKeyringFactory } from "../../local-keyring/localKeyringLockSupport";
import {
  LOCAL_BLOB_STORE_SCOPE_NAMESPACE,
  LOCAL_SQLITE_SCOPE_NAMESPACE,
} from "../../local-keyring/localKeyringScopes";

export const MISSING_LOCAL_KEYRING_SQLITE_ERROR =
  "A local keyring is required to encrypt the persistent SQLite database. " +
  "Refusing to fall back to a development key (the database would later " +
  "fail to decrypt once a keyring becomes available).";

const KEY_DERIVATION_TIMEOUT_MS = 15_000;

export interface ResolvedEngineOpenKeys {
  readonly blobKey: Uint8Array;
  readonly key: string;
}

export interface AppRuntimeEngineKeyResolver {
  readonly dispose: () => void;
  readonly resolve: (input: {
    readonly persistence: DatabasePersistenceMode;
    readonly scopeKey: string;
  }) => Promise<ResolvedEngineOpenKeys>;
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

export async function deriveKeysFromKeyring(
  keyring: LocalKeyring,
  scopeKey: string,
): Promise<ResolvedEngineOpenKeys> {
  const sqliteSession = await keyring.getOrCreateSession({
    namespace: LOCAL_SQLITE_SCOPE_NAMESPACE,
  });
  if (!sqliteSession) {
    throw new Error("Failed to obtain a local keyring session for SQLite.");
  }
  let key: string;
  try {
    key = sqliteSession.sqliteKey;
  } finally {
    sqliteSession.dispose();
  }

  const blobSession = await keyring.getOrCreateSession({
    namespace: LOCAL_BLOB_STORE_SCOPE_NAMESPACE,
  });
  if (!blobSession) {
    throw new Error("Failed to obtain a local keyring session for blobs.");
  }
  try {
    const blobKey = await blobSession.deriveKey(blobKeyPurpose(scopeKey));
    return { blobKey, key };
  } finally {
    blobSession.dispose();
  }
}

async function resolveWithTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
  onLateResolve?: (value: T) => void,
): Promise<T> {
  let timedOut = false;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  if (onLateResolve) {
    void operation.then(
      (value) => {
        if (timedOut) {
          onLateResolve(value);
        }
      },
      () => undefined,
    );
  }
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => {
          timedOut = true;
          reject(
            new Error(
              `Rust engine key derivation timed out after ${timeoutMs}ms.`,
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    if (timedOut) {
      onTimeout();
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Builds a single long-lived key resolver for opening the host Rust engine.
 * Reuses one cached keyring across SQLite and blob key derivation (retiring it
 * on timeout or `dispose`), fails hard on persistent (`opfs-sahpool`) opens
 * without a keyring, and mints fresh ephemeral random keys for keyringless
 * in-memory opens.
 */
export function createAppRuntimeEngineKeyResolver(
  createLocalKeyring: LocalKeyringFactory | undefined,
  derivationTimeoutMs = KEY_DERIVATION_TIMEOUT_MS,
): AppRuntimeEngineKeyResolver {
  let cachedKeyring: LocalKeyring | null = null;
  let queue: Promise<void> = Promise.resolve();

  const closeKeyring = (target: LocalKeyring | null, invalidate: boolean) => {
    if (!target) {
      return;
    }
    try {
      target.close?.();
    } catch {
      // Best-effort cleanup during timeout retirement or unmount.
    } finally {
      if (cachedKeyring === target) {
        cachedKeyring = null;
        if (invalidate) {
          createLocalKeyring?.invalidateCachedKeyring?.();
        }
      }
    }
  };

  return {
    dispose: () => {
      closeKeyring(cachedKeyring, false);
    },
    resolve: ({ persistence, scopeKey }) => {
      if (!createLocalKeyring) {
        if (persistence === "opfs-sahpool") {
          return Promise.reject(new Error(MISSING_LOCAL_KEYRING_SQLITE_ERROR));
        }
        const ephemeralDbKeyBytes = randomBytes32();
        try {
          return Promise.resolve({
            blobKey: randomBytes32(),
            key: bytesToHex(ephemeralDbKeyBytes),
          });
        } finally {
          ephemeralDbKeyBytes.fill(0);
        }
      }

      const operation = queue.then(async () => {
        const activeKeyring = cachedKeyring ?? createLocalKeyring();
        cachedKeyring = activeKeyring;
        return resolveWithTimeout(
          deriveKeysFromKeyring(activeKeyring, scopeKey),
          derivationTimeoutMs,
          () => closeKeyring(activeKeyring, true),
          (lateKeys) => {
            lateKeys.blobKey.fill(0);
          },
        );
      });
      queue = operation.then(
        () => undefined,
        () => undefined,
      );
      return operation;
    },
  };
}
