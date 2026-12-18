import { afterAll, beforeAll } from "bun:test";
import { createNativeDeviceBacking } from "./engineDeviceNativeStorage";
import type { EngineDeviceStorage } from "./engineDeviceTypes";
import { createWasmDeviceBacking } from "./engineDeviceWasmStorage";
import { createForgeryInterceptorState } from "./forgeOutgoingUpdate";
import type { DeviceTransport } from "./transport";

/** Why the scenario file now running keeps the WASM engine host, if it does. */
let wasmEngineHostReason: string | null = null;

/**
 * Keeps every device one scenario file opens on the WASM engine host instead
 * of `tearleads-native`. Call it once at the top of the file with what the
 * scenario needs that the native host cannot give it; the next file runs on
 * native again. Inside a `describe` it covers that block alone. Nothing else selects the WASM host, and a missing native
 * library fails the device's open rather than falling back to it.
 */
export function keepWasmEngineHost(reason: string): void {
  if (reason.trim().length === 0) {
    throw new Error("keepWasmEngineHost needs the reason native cannot run");
  }
  let enclosing: string | null = null;
  beforeAll(() => {
    enclosing = wasmEngineHostReason;
    wasmEngineHostReason = reason;
  });
  afterAll(() => {
    wasmEngineHostReason = enclosing;
  });
}

/** The engine host the scenario file now running opens its devices on. */
export function engineHostForNewDevices(): "native" | "wasm" {
  return wasmEngineHostReason === null ? "native" : "wasm";
}

export function createDeviceStorage(
  origin: string,
  label: string,
  createTransport: (upstream: string) => DeviceTransport,
): EngineDeviceStorage {
  const identity = {
    blobKey: crypto.getRandomValues(new Uint8Array(32)),
    databaseId: `${label}-${crypto.randomUUID()}`,
    runtimePeerSeed: crypto.randomUUID(),
  };
  const backing =
    engineHostForNewDevices() === "native"
      ? createNativeDeviceBacking(identity)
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
