interface FakeStore {
  readonly keyPath: string;
  readonly records: Map<string, unknown>;
}

type Listener = ((event: Event) => void) | null;

interface FakeTransaction {
  activeRequestCount: number;
  completed: boolean;
  error: Error | null;
  onabort: Listener;
  oncomplete: Listener;
  onerror: Listener;
  objectStore(name: string): IDBObjectStore;
}

interface FakeIndexedDbOptions {
  /** How many times opening a database fails before it works. */
  readonly failOpenCount?: number | undefined;
  /**
   * Observes every `close()`, by database name. `repeated` tells a connection
   * that was closed before: that is allowed, but it gives nothing back.
   */
  readonly onClose?:
    | ((databaseName: string, repeated: boolean) => void)
    | undefined;
  /** Observes each connection that opens, by database name. */
  readonly onOpen?: ((databaseName: string) => void) | undefined;
  /**
   * Rejects records that carry a live CryptoKey, the way WKWebView fails to
   * structured-clone a non-extractable CryptoKey into IndexedDB.
   */
  readonly rejectCryptoKeyValues?: boolean | undefined;
}

function namedError(name: string, message: string): Error {
  return Object.defineProperty(new Error(message), "name", { value: name });
}

/** A transaction ends with its last request, aborted if any of them failed. */
function finishRequest(transaction: FakeTransaction): void {
  transaction.activeRequestCount -= 1;
  if (transaction.completed || transaction.activeRequestCount !== 0) return;
  transaction.completed = true;
  if (transaction.error) transaction.onabort?.({} as Event);
  else transaction.oncomplete?.({} as Event);
}

function createRequest<T>(
  operation: () => T,
  transaction: FakeTransaction,
): IDBRequest<T> {
  const request = {
    error: null as Error | null,
    onerror: null as Listener,
    onsuccess: null as Listener,
    result: undefined as T,
  };
  transaction.activeRequestCount += 1;
  queueMicrotask(() => {
    try {
      request.result = operation();
      request.onsuccess?.({} as Event);
    } catch (error) {
      request.error =
        error instanceof Error ? error : new Error("IndexedDB request failed.");
      transaction.error = request.error;
      request.onerror?.({} as Event);
    } finally {
      finishRequest(transaction);
    }
  });
  return request as unknown as IDBRequest<T>;
}

function containsCryptoKey(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof CryptoKey !== "undefined" &&
    (value as { readonly key?: unknown }).key instanceof CryptoKey
  );
}

function createObjectStore(
  { keyPath, records }: FakeStore,
  transaction: FakeTransaction,
  { rejectCryptoKeyValues }: FakeIndexedDbOptions,
): IDBObjectStore {
  const write = (value: unknown, overwrite: boolean) =>
    createRequest(() => {
      const key = String((value as Record<string, unknown>)[keyPath]);
      if (!overwrite && records.has(key)) {
        throw namedError("ConstraintError", "IndexedDB record already exists.");
      }
      if (rejectCryptoKeyValues && containsCryptoKey(value)) {
        throw namedError("DataCloneError", "The object can not be cloned.");
      }
      // IndexedDB serializes a value on write, so the record does not change
      // with the caller's buffers, which the keyring may wipe.
      records.set(key, structuredClone(value));
      return key;
    }, transaction);
  return {
    add: (value: unknown) => write(value, false),
    delete: (key: IDBValidKey) =>
      createRequest(() => {
        records.delete(String(key));
        return undefined;
      }, transaction),
    // Each read returns a copy of its own, too.
    get: (key: IDBValidKey) =>
      createRequest(
        () => structuredClone(records.get(String(key))),
        transaction,
      ),
    put: (value: unknown) => write(value, true),
  } as unknown as IDBObjectStore;
}

function createTransaction(
  store: FakeStore,
  options: FakeIndexedDbOptions,
): FakeTransaction {
  const transaction: FakeTransaction = {
    activeRequestCount: 0,
    completed: false,
    error: null,
    objectStore: () => createObjectStore(store, transaction, options),
    onabort: null,
    oncomplete: null,
    onerror: null,
  };
  return transaction;
}

function createConnection(
  databaseName: string,
  stores: Map<string, FakeStore>,
  options: FakeIndexedDbOptions,
): IDBDatabase {
  let closed = false;
  options.onOpen?.(databaseName);
  return {
    close: () => {
      options.onClose?.(databaseName, closed);
      closed = true;
    },
    createObjectStore: (
      name: string,
      parameters?: { readonly keyPath?: string },
    ) => {
      const store: FakeStore = {
        keyPath: parameters?.keyPath ?? "keyId",
        records: new Map(),
      };
      stores.set(name, store);
      return createTransaction(store, options).objectStore(name);
    },
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    onversionchange: null,
    transaction: (names: string | Iterable<string>) => {
      const [name = ""] = typeof names === "string" ? [names] : names;
      const store = stores.get(name);
      if (!store) {
        throw new Error("Fake IndexedDB object store does not exist.");
      }
      return createTransaction(store, options);
    },
  } as unknown as IDBDatabase;
}

/**
 * An IndexedDB kept in memory, with the parts the local keyring uses: stores
 * with a key path, and transactions over one of them.
 */
export function createFakeIndexedDb(
  options: FakeIndexedDbOptions = {},
): IDBFactory {
  const databases = new Map<string, Map<string, FakeStore>>();
  let remainingOpenFailures = options.failOpenCount ?? 0;
  return {
    open: (name: string) => {
      const request = {
        error: null as Error | null,
        onerror: null as Listener,
        onsuccess: null as Listener,
        onupgradeneeded: null as Listener,
        result: undefined as IDBDatabase | undefined,
      };
      queueMicrotask(() => {
        if (remainingOpenFailures > 0) {
          remainingOpenFailures -= 1;
          request.error = namedError(
            "UnknownError",
            "Fake IndexedDB open failed.",
          );
          request.onerror?.({} as Event);
          return;
        }
        const existing = databases.get(name);
        const stores = existing ?? new Map<string, FakeStore>();
        databases.set(name, stores);
        request.result = createConnection(name, stores, options);
        if (!existing) request.onupgradeneeded?.({} as Event);
        request.onsuccess?.({} as Event);
      });
      return request as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}
