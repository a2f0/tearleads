import {
  type BlobStore,
  type TearleadsOptions,
  wrapEncryptedBlobStore,
} from "@tearleads/client-sdk";
import type { ExecSqlClientLike } from "@tearleads/client-sdk/sqlite";
import {
  nativeAes256GcmOpen,
  nativeAes256GcmSeal,
} from "@tearleads/core/native";
import type { TargetName } from "../targets";
import { createFileBlobStore } from "./fileBlobStore";
import {
  openPersistentDatabase,
  StoreUnreadableError,
} from "./persistentDatabase";
import { deriveStorageKey } from "./storageKeys";
import { acquireStoreLock, StoreBusyError } from "./storageLock";
import { ensureStoreDirectories, storeLocation } from "./storagePaths";

/** Which store a command opens. */
export interface StoreRequest {
  /** The directory local data is kept under. */
  readonly dataDir: string;
  /** Called once if another command holds the store and this one waits. */
  readonly onWait?: ((holderPid: number | null) => void) | undefined;
  readonly target: TargetName;
  /** How long to wait for a busy store; the lock's default when omitted. */
  readonly waitMs?: number | undefined;
}

/** The identity a store belongs to, whose signing key its keys derive from. */
interface StoreIdentity {
  readonly signingFingerprint: string;
  readonly signingPrivateKey: Uint8Array;
}

/** An identity's local data for one target, held open by this process. */
export interface OpenStore {
  readonly blobStore: BlobStore;
  readonly client: ExecSqlClientLike;
  /** Closes the database and lets the next command have the store. */
  close(): void;
  readonly principalHistoryKeyProvider: NonNullable<
    TearleadsOptions["principalHistoryKeyProvider"]
  >;
}

/** The start of every error the SDK's local schema check raises. */
const SCHEMA_ERROR_PREFIX = "Local database schema ";

/**
 * A failure to open a store, with what the user can do about it. Each way
 * out leaves the account usable: nothing here is fixed by waiting on another
 * device, and nothing is removed without being asked.
 */
function withWayOut(error: unknown, target: TargetName): unknown {
  const ephemeral = "pass --ephemeral to run this command without local data";
  const clear = `run \`tearleads storage clear --env ${target}\` to remove the local data (the next command pulls everything again)`;
  if (error instanceof StoreBusyError) {
    return new Error(`${error.message} Or ${ephemeral}.`, { cause: error });
  }
  if (error instanceof StoreUnreadableError) {
    return new Error(
      `${error.message} To continue, ${clear}, or ${ephemeral}.`,
      {
        cause: error,
      },
    );
  }
  if (error instanceof Error && error.message.startsWith(SCHEMA_ERROR_PREFIX)) {
    return new Error(
      `This account's local data does not match this version of tearleads (${error.message}). Update tearleads, or ${clear}, or ${ephemeral}.`,
      { cause: error },
    );
  }
  return error;
}

/**
 * Opens the store of `identity` for `request.target`, creating it on first
 * use: takes its lock, opens its encrypted database, and wraps its blob
 * directory for encryption. Every key is derived from the identity's signing
 * key, so the store holds nothing a recovery key cannot read back.
 */
export async function openStore(
  request: StoreRequest,
  identity: StoreIdentity,
): Promise<OpenStore> {
  const { dataDir, target } = request;
  const { signingFingerprint, signingPrivateKey } = identity;
  const location = storeLocation(dataDir, target, signingFingerprint);
  const key = (purpose: Parameters<typeof deriveStorageKey>[0]["purpose"]) =>
    deriveStorageKey({ purpose, signingPrivateKey, target });
  try {
    ensureStoreDirectories(dataDir, target, location);
    const lock = await acquireStoreLock(location.lockFile, {
      onWait: request.onWait,
      ...(request.waitMs === undefined ? {} : { waitMs: request.waitMs }),
    });
    try {
      const sqliteKey = key("sqlite");
      let database: Awaited<ReturnType<typeof openPersistentDatabase>>;
      try {
        database = await openPersistentDatabase({
          databaseFile: location.databaseFile,
          key: sqliteKey,
          lock,
        });
      } finally {
        sqliteKey.fill(0);
      }
      let blobStore: BlobStore;
      try {
        const blobKey = key("blobs");
        try {
          blobStore = wrapEncryptedBlobStore(
            createFileBlobStore({
              assertWritable: () => lock.assertHeld(),
              directory: location.blobDirectory,
              nameKey: key("blob-names"),
            }),
            {
              aead: { open: nativeAes256GcmOpen, seal: nativeAes256GcmSeal },
              key: blobKey,
              namespace: signingFingerprint,
            },
          );
        } finally {
          blobKey.fill(0);
        }
      } catch (error) {
        database.close();
        throw error;
      }
      return {
        blobStore,
        client: database.client,
        close() {
          try {
            blobStore.close?.();
          } finally {
            try {
              database.close();
            } finally {
              lock.release();
            }
          }
        },
        // A fresh copy each time: the SDK wipes the key after each use.
        principalHistoryKeyProvider: async (scope) => {
          if (scope.signingFingerprint !== signingFingerprint) {
            throw new Error(
              "A history key was asked for an identity this store does not belong to.",
            );
          }
          return key("principal-history");
        },
      };
    } catch (error) {
      lock.release();
      throw error;
    }
  } catch (error) {
    throw withWayOut(error, target);
  }
}
