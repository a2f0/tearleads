import {
  SAHPOOL_STEP_HANG_TIMEOUT_MS,
  SahPoolStepTimeoutError,
  withSahPoolStepHangTimeout,
} from "@tearleads/sqlite-worker/sah-pool-hang-timeout";
import {
  createOpfsSahPoolBlobPack,
  type OpfsSahPoolBlobPackOptions,
  type OpfsSahPoolBlobStore,
  type SyncAccessHandleLike,
} from "./opfsSahPoolBlobPack";

export type {
  OpfsSahPoolBlobPackOptions,
  OpfsSahPoolBlobStore,
  SyncAccessHandleLike,
} from "./opfsSahPoolBlobPack";

export const OPFS_BLOB_STORE_ROOT_DIR = "tearleads-blobs";

const ACTIVE_FILE_NAME = "blobs.active";
const PACK_0_FILE_NAME = "blobs-0.pack";
const PACK_1_FILE_NAME = "blobs-1.pack";
const DEFAULT_OPEN_RETRIES = 12;
const DEFAULT_RETRY_BASE_MS = 25;
const MAX_RETRY_DELAY_MS = 250;
const DEFAULT_DELETE_RETRIES = 10;
const DEFAULT_DELETE_RETRY_MS = 100;

export interface OpfsFileHandleLike {
  createSyncAccessHandle(): Promise<SyncAccessHandleLike>;
}

export interface OpfsDirectoryHandleLike {
  getDirectoryHandle(
    name: string,
    options?: { readonly create?: boolean },
  ): Promise<OpfsDirectoryHandleLike>;
  getFileHandle(
    name: string,
    options?: { readonly create?: boolean },
  ): Promise<OpfsFileHandleLike>;
  removeEntry(
    name: string,
    options?: { readonly recursive?: boolean },
  ): Promise<void>;
}

export interface OpenOpfsSahPoolBlobStoreOptions
  extends OpfsSahPoolBlobPackOptions {
  readonly getRootDirectory?: () => Promise<OpfsDirectoryHandleLike>;
  readonly maxAcquireAttempts?: number;
  readonly retryBaseMs?: number;
  readonly stepHangTimeoutMs?: number;
}

export interface DeleteOpfsSahPoolBlobStoreOptions {
  readonly getRootDirectory?: () => Promise<OpfsDirectoryHandleLike>;
  readonly attempts?: number;
  readonly retryDelayMs?: number;
}

function isDomErrorNamed(error: unknown, name: string): boolean {
  return error instanceof Error && error.name === name;
}

function isContentionError(error: unknown): boolean {
  return (
    isDomErrorNamed(error, "NoModificationAllowedError") ||
    isDomErrorNamed(error, "InvalidStateError")
  );
}

function waitMs(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

function isSyncAccessHandleLike(value: unknown): value is SyncAccessHandleLike {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return (
    typeof Reflect.get(value, "read") === "function" &&
    typeof Reflect.get(value, "write") === "function" &&
    typeof Reflect.get(value, "getSize") === "function" &&
    typeof Reflect.get(value, "truncate") === "function" &&
    typeof Reflect.get(value, "flush") === "function" &&
    typeof Reflect.get(value, "close") === "function"
  );
}

function adaptDomFileHandle(handle: FileSystemFileHandle): OpfsFileHandleLike {
  return {
    async createSyncAccessHandle(): Promise<SyncAccessHandleLike> {
      const fn: unknown = Reflect.get(handle, "createSyncAccessHandle");
      if (typeof fn !== "function") {
        throw new Error(
          "OPFS FileSystemSyncAccessHandle is only available inside a Dedicated Worker.",
        );
      }
      const raw: unknown = await Reflect.apply(fn, handle, []);
      if (!isSyncAccessHandleLike(raw)) {
        throw new Error(
          "Browser createSyncAccessHandle() returned an invalid handle.",
        );
      }
      return raw;
    },
  };
}

function adaptDomDirectoryHandle(
  dir: FileSystemDirectoryHandle,
): OpfsDirectoryHandleLike {
  return {
    async getDirectoryHandle(name, opts) {
      return adaptDomDirectoryHandle(await dir.getDirectoryHandle(name, opts));
    },
    async getFileHandle(name, opts) {
      return adaptDomFileHandle(await dir.getFileHandle(name, opts));
    },
    removeEntry(name, opts) {
      return dir.removeEntry(name, opts);
    },
  };
}

async function defaultGetOpfsRoot(): Promise<OpfsDirectoryHandleLike> {
  if (
    typeof navigator !== "object" ||
    !navigator.storage ||
    typeof navigator.storage.getDirectory !== "function"
  ) {
    throw new Error("Origin Private File System (OPFS) is unavailable.");
  }
  return adaptDomDirectoryHandle(await navigator.storage.getDirectory());
}

/**
 * Derives a collision-free, path-safe OPFS subdirectory name for `scopeKey`
 * using SHA-256 so distinct scopes (e.g. `"a/b"` vs `"a_b"`) never collide and
 * raw scope identifiers are never written into directory names.
 */
export async function deriveOpfsBlobScopeDirName(
  scopeKey: string,
): Promise<string> {
  if (scopeKey.length === 0) {
    throw new Error("OPFS blob store scopeKey must not be empty.");
  }
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(scopeKey),
  );
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 20; i += 1) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return `scope-${hex}`;
}

async function acquireSyncHandleWithRetry(
  dir: OpfsDirectoryHandleLike,
  fileName: string,
  maxAttempts: number,
  retryBaseMs: number,
  stepHangTimeoutMs: number,
): Promise<SyncAccessHandleLike> {
  const fileHandle = await dir.getFileHandle(fileName, { create: true });
  let delayMs = retryBaseMs;
  for (let attempt = 1; ; attempt += 1) {
    let handlePromise: Promise<SyncAccessHandleLike> | null = null;
    try {
      handlePromise = fileHandle.createSyncAccessHandle();
      return await withSahPoolStepHangTimeout(handlePromise, stepHangTimeoutMs);
    } catch (error: unknown) {
      if (error instanceof SahPoolStepTimeoutError) {
        if (handlePromise) {
          void handlePromise.then(
            (lateHandle) => {
              try {
                lateHandle.close();
              } catch {
                // Best-effort close if a timed-out handle later resolves.
              }
            },
            () => {
              // Rejection is already swallowed by withSahPoolStepHangTimeout.
            },
          );
        }
        throw error;
      }
      if (!isContentionError(error) || attempt >= maxAttempts) {
        throw error;
      }
      await waitMs(delayMs);
      delayMs = Math.min(delayMs * 2, MAX_RETRY_DELAY_MS);
    }
  }
}

/**
 * Opens a Dedicated Worker synchronous OPFS `FileSystemSyncAccessHandle` blob
 * store scoped to `scopeKey` under `/tearleads-blobs/<sha256-scope>/`.
 *
 * Acquires 3 pre-opened handles once during `open()`, after which all
 * `readBlob`, `writeBlob`, `deleteBlob`, `compact`, and `clear` calls run
 * 100% synchronously for `tearleads-engine-wasm`'s `host_blob_op` import.
 */
export async function openOpfsSahPoolBlobStore(
  scopeKey: string,
  options: OpenOpfsSahPoolBlobStoreOptions = {},
): Promise<OpfsSahPoolBlobStore> {
  const getRoot = options.getRootDirectory ?? defaultGetOpfsRoot;
  const maxAttempts = options.maxAcquireAttempts ?? DEFAULT_OPEN_RETRIES;
  const retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  const stepHangTimeoutMs =
    options.stepHangTimeoutMs ?? SAHPOOL_STEP_HANG_TIMEOUT_MS;

  const root = await getRoot();
  const blobsRoot = await root.getDirectoryHandle(OPFS_BLOB_STORE_ROOT_DIR, {
    create: true,
  });
  const scopeDirName = await deriveOpfsBlobScopeDirName(scopeKey);
  const scopeDir = await blobsRoot.getDirectoryHandle(scopeDirName, {
    create: true,
  });

  const acquired: SyncAccessHandleLike[] = [];
  try {
    const active = await acquireSyncHandleWithRetry(
      scopeDir,
      ACTIVE_FILE_NAME,
      maxAttempts,
      retryBaseMs,
      stepHangTimeoutMs,
    );
    acquired.push(active);
    const pack0 = await acquireSyncHandleWithRetry(
      scopeDir,
      PACK_0_FILE_NAME,
      maxAttempts,
      retryBaseMs,
      stepHangTimeoutMs,
    );
    acquired.push(pack0);
    const pack1 = await acquireSyncHandleWithRetry(
      scopeDir,
      PACK_1_FILE_NAME,
      maxAttempts,
      retryBaseMs,
      stepHangTimeoutMs,
    );
    acquired.push(pack1);
    return createOpfsSahPoolBlobPack(
      scopeKey,
      { active, pack0, pack1 },
      options,
    );
  } catch (error: unknown) {
    for (const handle of acquired) {
      try {
        handle.close();
      } catch {
        // Release any already-acquired OPFS SyncAccessHandles on open error.
      }
    }
    throw error;
  }
}

async function removeEntryWithRetry(
  blobsRoot: OpfsDirectoryHandleLike,
  scopeDirName: string,
  attempts: number,
  retryDelayMs: number,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await blobsRoot.removeEntry(scopeDirName, { recursive: true });
      return;
    } catch (error: unknown) {
      if (isDomErrorNamed(error, "NotFoundError")) {
        return;
      }
      if (attempt >= attempts) {
        throw new Error(
          `Could not remove OPFS blob store for scope "${scopeDirName}".`,
          { cause: error },
        );
      }
      await waitMs(retryDelayMs);
    }
  }
}

async function resolveBlobsRootIfPresent(
  getRoot: () => Promise<OpfsDirectoryHandleLike>,
): Promise<OpfsDirectoryHandleLike | null> {
  const root = await getRoot();
  try {
    return await root.getDirectoryHandle(OPFS_BLOB_STORE_ROOT_DIR, {
      create: false,
    });
  } catch (error: unknown) {
    if (isDomErrorNamed(error, "NotFoundError")) {
      return null;
    }
    throw error;
  }
}

/**
 * Permanently removes the OPFS blob directory for `scopeKey` (retrying briefly
 * while a just-closed worker releases its `FileSystemSyncAccessHandle`s).
 */
export async function deleteOpfsSahPoolBlobStore(
  scopeKey: string,
  options: DeleteOpfsSahPoolBlobStoreOptions = {},
): Promise<void> {
  if (
    !options.getRootDirectory &&
    (typeof navigator !== "object" ||
      !navigator.storage ||
      typeof navigator.storage.getDirectory !== "function")
  ) {
    return;
  }
  const getRoot = options.getRootDirectory ?? defaultGetOpfsRoot;
  const scopeDirName = await deriveOpfsBlobScopeDirName(scopeKey);
  const blobsRoot = await resolveBlobsRootIfPresent(getRoot);
  if (!blobsRoot) {
    return;
  }
  await removeEntryWithRetry(
    blobsRoot,
    scopeDirName,
    options.attempts ?? DEFAULT_DELETE_RETRIES,
    options.retryDelayMs ?? DEFAULT_DELETE_RETRY_MS,
  );
}
