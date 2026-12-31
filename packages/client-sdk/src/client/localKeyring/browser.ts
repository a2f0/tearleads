import { createIndexedDbWrappingKeyKeystore } from "./indexedDbKeystore";
import {
  createIndexedDbLocalKeyringManifestStore,
  isIndexedDbAvailable,
} from "./indexedDbManifestStore";
import { createLocalStorageLocalKeyringManifestStore } from "./localStorageManifestStore";
import { createLocalKeyring } from "./service";
import type {
  LocalKeyring,
  LocalKeyringManifestStorage,
  LocalKeyringManifestStore,
} from "./types";

export interface BrowserLocalKeyringOptions {
  readonly databaseName?: string | undefined;
  readonly indexedDB?: IDBFactory | undefined;
  /** Explicit manifest store; overrides the default IndexedDB/localStorage selection. */
  readonly manifestStore?: LocalKeyringManifestStore | undefined;
  /** localStorage-backed manifest storage (forces the localStorage store). */
  readonly manifestStorage?: LocalKeyringManifestStorage | undefined;
  readonly manifestStoragePrefix?: string | undefined;
  readonly objectStoreName?: string | undefined;
  readonly provider?: string | undefined;
  readonly now?: (() => Date) | undefined;
}

/**
 * Selects the manifest store for a browser keyring: IndexedDB when available (so
 * the manifest shares the OPFS-persisted database's eviction bucket — the fix for
 * the cipher-key/database desync that produced SQLITE_NOTADB — and lives where the
 * wrapping key already does), otherwise localStorage. Falling back to localStorage
 * is safe precisely where IndexedDB is absent: there is no persistent database to
 * desync from in that case.
 */
export function createBrowserLocalKeyringManifestStore(
  options: {
    readonly indexedDB?: IDBFactory | undefined;
    readonly prefix?: string | undefined;
    readonly storage?: LocalKeyringManifestStorage | undefined;
  } = {},
): LocalKeyringManifestStore {
  if (options.indexedDB || isIndexedDbAvailable()) {
    return createIndexedDbLocalKeyringManifestStore({
      indexedDB: options.indexedDB,
    });
  }
  return createLocalStorageLocalKeyringManifestStore({
    prefix: options.prefix,
    storage: options.storage,
  });
}

/**
 * Selects the browser manifest backend (IndexedDB when available, else
 * localStorage). Every browser-family keyring — including the PIN-code
 * variant — must resolve through this one helper so a manifest is always
 * written where every reader looks for it.
 */
export function resolveBrowserLocalKeyringManifestStore(options: {
  readonly indexedDB?: IDBFactory | undefined;
  readonly manifestStorage?: LocalKeyringManifestStorage | undefined;
  readonly manifestStoragePrefix?: string | undefined;
  readonly manifestStore?: LocalKeyringManifestStore | undefined;
}): LocalKeyringManifestStore {
  return (
    options.manifestStore ??
    (options.manifestStorage
      ? createLocalStorageLocalKeyringManifestStore({
          prefix: options.manifestStoragePrefix,
          storage: options.manifestStorage,
        })
      : createBrowserLocalKeyringManifestStore({
          indexedDB: options.indexedDB,
          prefix: options.manifestStoragePrefix,
        }))
  );
}

export function createBrowserLocalKeyring(
  options: BrowserLocalKeyringOptions = {},
): LocalKeyring {
  return createLocalKeyring({
    keystore: createIndexedDbWrappingKeyKeystore({
      databaseName: options.databaseName,
      indexedDB: options.indexedDB,
      objectStoreName: options.objectStoreName,
      provider: options.provider,
    }),
    manifestStore: resolveBrowserLocalKeyringManifestStore(options),
    now: options.now,
  });
}
