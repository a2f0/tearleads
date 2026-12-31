import { bytesToBase64 } from "@tearleads/encoding";
import type { DatabasePersistenceMode } from "@tearleads/sqlite-worker/types";
import { deriveLocalEngineBlobKey } from "../sqlite/engine-worker/sqlite/localEngineBlobKey";

export interface RemoteEngineOpenOptions {
  /** The key of the stored files. Without it, one is derived from `key`. */
  readonly blobKey?: Uint8Array | undefined;
  /** Defaults to `scopeKey`. */
  readonly blobNamespace?: string | undefined;
  readonly dbName: string;
  readonly key: string;
  readonly persistence: DatabasePersistenceMode;
  readonly runtimePeerSeed?: string | undefined;
  readonly scopeKey: string;
}

async function encodeBlobKey(
  options: RemoteEngineOpenOptions,
): Promise<string> {
  if (options.blobKey) return bytesToBase64(options.blobKey);
  const derived = await deriveLocalEngineBlobKey(options.key, options.scopeKey);
  try {
    return bytesToBase64(derived);
  } finally {
    derived.fill(0);
  }
}

/** What a native shell sends its host process to open an engine. */
export async function remoteEngineOpenParams(options: RemoteEngineOpenOptions) {
  return {
    // A database in memory keeps no files.
    ...(options.persistence === "memory"
      ? {}
      : { blobKeyBase64: await encodeBlobKey(options) }),
    blobNamespace: options.blobNamespace ?? options.scopeKey,
    cipher: "chacha20",
    dbName: options.dbName,
    key: options.key,
    persistence: options.persistence,
    ...(options.runtimePeerSeed !== undefined
      ? { runtimePeerSeed: options.runtimePeerSeed }
      : {}),
  } as const;
}
