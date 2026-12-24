import type { StoredDocumentKind } from "../data/documents/documentKindTypes";
import type { EngineClient } from "../engine";

/**
 * Whether open documents hold edits that are not in SQLite: `waiting` once a
 * write has been under way for a while, `failed` when one could not be stored.
 */
export type EngineUnsavedDocuments = "failed" | "none" | "waiting";

/** A document that is not stored, although something is being written into it here. */
export interface EngineUnstoredDocument {
  readonly containerId: string | null;
  readonly documentId: string | null;
  readonly documentKind: StoredDocumentKind;
  readonly localId: string;
}

export interface EngineDocumentWriteProbe {
  readonly hasQueuedWrites: () => boolean;
  readonly hasUnsavedLocalEdits: () => boolean;
  readonly unsaved: () => EngineUnsavedDocuments;
  readonly unstored: () => EngineUnstoredDocument | null;
}

interface EngineDocumentWrites {
  readonly listeners: Set<() => void>;
  readonly probes: Map<string, EngineDocumentWriteProbe>;
  unsaved: EngineUnsavedDocuments;
  /** The one that was opened last comes first. */
  unstored: ReadonlyArray<EngineUnstoredDocument>;
}

const writesByClient = new WeakMap<EngineClient, EngineDocumentWrites>();

function getOrCreateWrites(client: EngineClient): EngineDocumentWrites {
  let writes = writesByClient.get(client);
  if (!writes) {
    writes = {
      listeners: new Set(),
      probes: new Map(),
      unsaved: "none",
      unstored: [],
    };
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
  const unstored = Array.from(writes.probes.values(), (probe) =>
    probe.unstored(),
  )
    .filter((document) => document !== null)
    .reverse();
  const isSameList =
    JSON.stringify(unstored) === JSON.stringify(writes.unstored);
  if (unsaved === writes.unsaved && isSameList) return;
  writes.unsaved = unsaved;
  if (!isSameList) writes.unstored = unstored;
  for (const listener of Array.from(writes.listeners)) listener();
}

export function readEngineUnsavedDocuments(
  client: EngineClient | null,
): EngineUnsavedDocuments {
  return client ? getOrCreateWrites(client).unsaved : "none";
}

const NONE_UNSTORED: ReadonlyArray<EngineUnstoredDocument> = [];

/**
 * The documents that are created with their first write, and hold something
 * that is not stored yet or could not be. No list of the engine has them.
 */
export function readEngineUnstoredDocuments(
  client: EngineClient | null,
): ReadonlyArray<EngineUnstoredDocument> {
  return client ? getOrCreateWrites(client).unstored : NONE_UNSTORED;
}

/** Tells about a change of either of the two answers above. */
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
