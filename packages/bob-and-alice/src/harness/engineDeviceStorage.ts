import { afterAll, beforeAll } from "bun:test";
import {
  createNativeDeviceBacking,
  createNativeMemoryDeviceBacking,
} from "./engineDeviceNativeStorage";
import type { EngineDeviceStorage } from "./engineDeviceTypes";
import { createWasmDeviceBacking } from "./engineDeviceWasmStorage";
import { createForgeryInterceptorState } from "./forgeOutgoingUpdate";
import type { DeviceTransport } from "./transport";

/** Why the scenario file now running keeps the WASM engine host, innermost last. */
const wasmEngineHostReasons: string[] = [];

/** Why the scenario file now running keeps persistent file-backed native vaults, innermost last. */
const persistentBackingReasons: string[] = [];

function registerScopedReason(
  stack: string[],
  reason: string,
  blankMessage: string,
): void {
  if (reason.trim().length === 0) {
    throw new Error(blankMessage);
  }
  beforeAll(() => {
    stack.push(reason);
  });
  afterAll(() => {
    stack.pop();
  });
}

/**
 * Keeps every device one scenario file opens on the WASM engine host instead
 * of `tearleads-native`. Call it once at the top of the file with what the
 * scenario needs that the native host cannot give it; the next file runs on
 * native again. Inside a `describe` it covers that block alone. Nothing else selects the WASM host, and a missing native
 * library fails the device's open rather than falling back to it.
 */
export function keepWasmEngineHost(reason: string): void {
  registerScopedReason(
    wasmEngineHostReasons,
    reason,
    "keepWasmEngineHost needs the reason native cannot run",
  );
}

/**
 * Keeps every native device one scenario file opens on ChaCha20 file-backed
 * SQLite (`openNativePersistentEngine`) instead of the default in-memory
 * native engine. Call it once at the top of a file whose scenarios restart or
 * reload devices or inspect raw `DeviceSql`; for a single test or device inside
 * a file, pass `{ persistent: true }` to `World.create`, `world.register`, or
 * `world.newDevice` instead.
 */
export function keepPersistentDeviceBacking(reason: string): void {
  registerScopedReason(
    persistentBackingReasons,
    reason,
    "keepPersistentDeviceBacking needs the reason in-memory cannot run",
  );
}

/** The engine host the scenario file now running opens its devices on. */
export function engineHostForNewDevices(): "native" | "wasm" {
  return wasmEngineHostReasons.length === 0 ? "native" : "wasm";
}

/** Whether new native devices in the current file default to persistent vaults. */
export function persistentBackingForNewDevices(): boolean {
  return (
    wasmEngineHostReasons.length > 0 || persistentBackingReasons.length > 0
  );
}

export function createDeviceStorage(
  origin: string,
  label: string,
  createTransport: (upstream: string) => DeviceTransport,
  runtimePeerSeed: string = crypto.randomUUID(),
  fastLaneBackoff = false,
  persistent = false,
  fastKeyRotation = false,
): EngineDeviceStorage {
  const identity = {
    blobKey: crypto.getRandomValues(new Uint8Array(32)),
    databaseId: `${label}-${crypto.randomUUID()}`,
    runtimePeerSeed,
  };
  const host = engineHostForNewDevices();
  if (fastLaneBackoff && host !== "native") {
    throw new Error(
      "fastLaneBackoff requires the native engine host and cannot be combined with keepWasmEngineHost",
    );
  }
  if (fastKeyRotation && host !== "native") {
    throw new Error(
      "fastKeyRotation requires the native engine host and cannot be combined with keepWasmEngineHost",
    );
  }
  const usePersistent = persistent || persistentBackingReasons.length > 0;
  const backing =
    host === "native"
      ? usePersistent
        ? createNativeDeviceBacking(identity, {
            fastKeyRotation,
            fastLaneBackoff,
          })
        : createNativeMemoryDeviceBacking(identity, {
            fastKeyRotation,
            fastLaneBackoff,
          })
      : createWasmDeviceBacking(identity);
  try {
    return {
      ...identity,
      ...backing,
      errors: [],
      forgery: createForgeryInterceptorState(),
      incidents: [],
      transport: createTransport(origin),
    };
  } catch (error) {
    backing.destroy();
    throw error;
  }
}
