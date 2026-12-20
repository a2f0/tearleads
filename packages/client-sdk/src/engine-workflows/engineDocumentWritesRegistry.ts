import type { EngineClient } from "../engine";

/**
 * Whether open documents hold edits that are not in SQLite: `waiting` once a
 * write has been under way for a while, `failed` when one could not be stored.
 */
export type EngineUnsavedDocuments = "failed" | "none" | "waiting";

export interface EngineDocumentWriteProbe {
  readonly hasQueuedWrites: () => boolean;
  readonly hasUnsavedLocalEdits: () => boolean;
  readonly unsaved: () => EngineUnsavedDocuments;
}

interface EngineDocumentWrites {
  readonly listeners: Set<() => void>;
  readonly probes: Map<string, EngineDocumentWriteProbe>;
  unsaved: EngineUnsavedDocuments;
}

const writesByClient = new WeakMap<EngineClient, EngineDocumentWrites>();

function getOrCreateWrites(client: EngineClient): EngineDocumentWrites {
  let writes = writesByClient.get(client);
  if (!writes) {
    writes = { listeners: new Set(), probes: new Map(), unsaved: "none" };
    writesByClient.set(client, writes);
  }
  return writes;
}

/** Registers an open Rust-engine document store's pending-write probe. */
export function registerEngineDocumentWriteProbe(
  client: EngineClient,
  localId: string,
  probe: EngineDocumentWriteProbe,
): void {
  getOrCreateWrites(client).probes.set(localId, probe);
}

/** Unregisters a disposed Rust-engine document store's pending-write probe. */
export function unregisterEngineDocumentWriteProbe(
  client: EngineClient,
  localId: string,
): void {
  getOrCreateWrites(client).probes.delete(localId);
  refreshEngineUnsavedDocuments(client);
}

/** Asks the open documents again and tells the subscribers about a change. */
export function refreshEngineUnsavedDocuments(client: EngineClient): void {
  const writes = getOrCreateWrites(client);
  const states = Array.from(writes.probes.values(), (probe) => probe.unsaved());
  const unsaved =
    (["failed", "waiting"] as const).find((state) => states.includes(state)) ??
    "none";
  if (unsaved === writes.unsaved) return;
  writes.unsaved = unsaved;
  for (const listener of Array.from(writes.listeners)) listener();
}

export function readEngineUnsavedDocuments(
  client: EngineClient | null,
): EngineUnsavedDocuments {
  return client ? getOrCreateWrites(client).unsaved : "none";
}

export function subscribeEngineUnsavedDocuments(
  client: EngineClient,
  listener: () => void,
): () => void {
  const { listeners } = getOrCreateWrites(client);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Returns true if any open Rust-engine document store for `client` has queued
 * writes or unsaved local edits not yet persisted to SQLite.
 */
export function hasPendingEngineDocumentWrites(
  client: EngineClient | null,
): boolean {
  if (!client) return false;
  for (const probe of getOrCreateWrites(client).probes.values()) {
    if (probe.hasQueuedWrites() || probe.hasUnsavedLocalEdits()) {
      return true;
    }
  }
  return false;
}
