import type { EngineClient } from "@tearleads/client-sdk";

export interface EngineDocumentWriteProbe {
  readonly hasQueuedWrites: () => boolean;
  readonly hasUnsavedLocalEdits: () => boolean;
}

const probesByClient = new WeakMap<
  EngineClient,
  Map<string, EngineDocumentWriteProbe>
>();

/** Registers an open Rust-engine document store's pending-write probe. */
export function registerEngineDocumentWriteProbe(
  client: EngineClient,
  localId: string,
  probe: EngineDocumentWriteProbe,
): void {
  let byId = probesByClient.get(client);
  if (!byId) {
    byId = new Map();
    probesByClient.set(client, byId);
  }
  byId.set(localId, probe);
}

/** Unregisters a disposed Rust-engine document store's pending-write probe. */
export function unregisterEngineDocumentWriteProbe(
  client: EngineClient,
  localId: string,
  probe: EngineDocumentWriteProbe,
): void {
  const byId = probesByClient.get(client);
  if (byId?.get(localId) === probe) {
    byId.delete(localId);
  }
}

/**
 * Returns true if any open Rust-engine document store for `client` has queued
 * writes or unsaved local edits not yet persisted to SQLite.
 */
export function hasPendingEngineDocumentWrites(
  client: EngineClient | null,
): boolean {
  if (!client) return false;
  const byId = probesByClient.get(client);
  if (!byId) return false;
  for (const probe of byId.values()) {
    if (probe.hasQueuedWrites() || probe.hasUnsavedLocalEdits()) {
      return true;
    }
  }
  return false;
}
