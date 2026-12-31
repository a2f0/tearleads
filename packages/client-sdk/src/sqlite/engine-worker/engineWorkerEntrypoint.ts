import {
  type CoLocatedRustEngineWorkerHost,
  type CoLocatedRustEngineWorkerScope,
  createCoLocatedRustEngineWorkerHost,
  createInMemoryEngineBlobStore,
} from "./coLocatedRustEngineWorker";
import type { CoLocatedRustWorkerMessage } from "./coLocatedRustWorkerProtocol";
import {
  deleteOpfsSahPoolBlobStore,
  openOpfsSahPoolBlobStore,
} from "./opfsSahPoolBlobStore";
import type { CoLocatedRustEnginePushEvent } from "./protocol/coLocatedRustEngineProtocol";
import { createSqliteWasmCoLocatedBackend } from "./sqlite/coLocatedSqliteWasmBackend";

interface RawDedicatedWorkerGlobal {
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener?(type: string, listener: EventListener): void;
  postMessage(
    message: CoLocatedRustWorkerMessage,
    transfer?: Transferable[],
  ): void;
}

function isRawDedicatedWorkerGlobal(
  value: unknown,
): value is RawDedicatedWorkerGlobal {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "addEventListener") === "function" &&
    typeof Reflect.get(value, "postMessage") === "function"
  );
}

function adaptDedicatedWorkerScope(
  raw: RawDedicatedWorkerGlobal,
): CoLocatedRustEngineWorkerScope {
  const listeners = new Map<
    (event: MessageEvent<unknown>) => void,
    EventListener
  >();
  return {
    addEventListener(type, listener) {
      const wrapped: EventListener = (event) => {
        if (event instanceof MessageEvent) {
          listener(event);
        }
      };
      listeners.set(listener, wrapped);
      raw.addEventListener(type, wrapped);
    },
    postMessage(message, transfer) {
      if (transfer !== undefined) {
        raw.postMessage(message, transfer);
      } else {
        raw.postMessage(message);
      }
    },
    removeEventListener(type, listener) {
      const wrapped = listeners.get(listener);
      if (wrapped) {
        listeners.delete(listener);
        raw.removeEventListener?.(type, wrapped);
      }
    },
  };
}

async function fetchAndCompileEngineWasm(): Promise<WebAssembly.Module> {
  const wasmUrl = new URL("tearleads_engine_wasm.wasm", import.meta.url);
  const response = await fetch(wasmUrl);
  if (!response.ok) {
    throw new Error(
      `Failed to fetch ${wasmUrl.href}: HTTP ${response.status} ${response.statusText}`,
    );
  }
  if (typeof WebAssembly.compileStreaming === "function") {
    try {
      return await WebAssembly.compileStreaming(response.clone());
    } catch {
      // Fall back to arrayBuffer compilation when MIME type is not application/wasm.
    }
  }
  return WebAssembly.compile(await response.arrayBuffer());
}

function postPushEvent(
  scope: CoLocatedRustEngineWorkerScope,
  event: CoLocatedRustEnginePushEvent,
): void {
  try {
    scope.postMessage(event);
  } catch {
    // Ignore push delivery failures after main-thread teardown.
  }
}

function hasLocalSeedingOptInParam(rawParams: string): boolean {
  return (
    rawParams.length > 0 &&
    new URLSearchParams(rawParams).get("allowLocalSeeding") === "1"
  );
}

function hasLocalSeedingOptInFlag(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.searchParams.get("allowLocalSeeding") === "1") {
      return true;
    }
    const rawHash = parsed.hash.startsWith("#")
      ? parsed.hash.slice(1)
      : parsed.hash;
    return hasLocalSeedingOptInParam(rawHash);
  } catch {
    return false;
  }
}

function readWorkerName(): string | null {
  const name = Reflect.get(globalThis, "name");
  return typeof name === "string" && name.length > 0 ? name : null;
}

function readWorkerLocationHref(): string | null {
  const loc = Reflect.get(globalThis, "location");
  if (typeof loc === "object" && loc !== null) {
    const href = Reflect.get(loc, "href");
    if (typeof href === "string" && href.length > 0) {
      return href;
    }
  }
  return null;
}

function resolveWorkerStartupLocalSeedingOptIn(): boolean {
  const workerName = readWorkerName();
  if (workerName !== null && hasLocalSeedingOptInParam(workerName)) {
    return true;
  }
  const locationHref = readWorkerLocationHref();
  if (locationHref !== null && hasLocalSeedingOptInFlag(locationHref)) {
    return true;
  }
  return hasLocalSeedingOptInFlag(import.meta.url);
}

/**
 * Registers the browser Dedicated Worker host that co-locates
 * `tearleads_engine_wasm.wasm`, `sqlite3.wasm` (`opfs-sahpool` + ChaCha20),
 * synchronous OPFS `FileSystemSyncAccessHandle` encrypted blob storage, and
 * the step-driven async sync runner in one thread.
 */
export function registerCoLocatedRustEngineWorker(
  scope?: CoLocatedRustEngineWorkerScope,
  options?: { readonly allowLocalSeeding?: boolean | undefined },
): CoLocatedRustEngineWorkerHost {
  const resolvedScope =
    scope ??
    (isRawDedicatedWorkerGlobal(globalThis)
      ? adaptDedicatedWorkerScope(globalThis)
      : null);
  if (!resolvedScope) {
    throw new Error(
      "Co-located Rust engine worker must run inside a Dedicated Worker scope.",
    );
  }
  const allowLocalSeeding =
    options?.allowLocalSeeding ?? resolveWorkerStartupLocalSeedingOptIn();
  const host = createCoLocatedRustEngineWorkerHost({
    ...(allowLocalSeeding ? { allowLocalSeeding: true } : {}),
    backend: createSqliteWasmCoLocatedBackend(),
    blobs: async (openOptions) => {
      if (openOptions.persistence === "opfs-sahpool") {
        return openOpfsSahPoolBlobStore(openOptions.scopeKey);
      }
      const mem = createInMemoryEngineBlobStore();
      return {
        clear: () => mem.clear(),
        close: () => mem.clear(),
        deleteBlob: (key) => mem.deleteBlob(key),
        readBlob: (key) => mem.readBlob(key),
        writeBlob: (key, bytes) => mem.writeBlob(key, bytes),
      };
    },
    deleteBlobs: (scopeKey, persistence) =>
      persistence === "opfs-sahpool"
        ? deleteOpfsSahPoolBlobStore(scopeKey)
        : undefined,
    syncNetwork: {
      onHttpMetric: (metric) =>
        postPushEvent(resolvedScope, { event: "httpMetric", metric }),
      onInvalidateSlices: (sliceKeys) =>
        postPushEvent(resolvedScope, { event: "invalidateSlices", sliceKeys }),
      onPaymentRequired: (organizationId) =>
        postPushEvent(resolvedScope, {
          event: "paymentRequired",
          organizationId,
        }),
      onSyncError: (error) =>
        postPushEvent(resolvedScope, {
          event: "syncError",
          message: error.message,
        }),
      onSyncStatus: (status) =>
        postPushEvent(resolvedScope, { event: "syncStatus", status }),
      onSyncTrace: (message) =>
        postPushEvent(resolvedScope, { event: "syncTrace", message }),
    },
    wasmModule: fetchAndCompileEngineWasm,
  });
  host.attach(resolvedScope);
  return host;
}

if (
  typeof globalThis !== "undefined" &&
  typeof Reflect.get(globalThis, "window") === "undefined" &&
  isRawDedicatedWorkerGlobal(globalThis)
) {
  registerCoLocatedRustEngineWorker();
}
