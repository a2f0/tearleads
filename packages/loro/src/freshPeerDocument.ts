import { LoroDoc } from "loro-crdt";
import { recordChangeTimestamps } from "./changeTimestamps";

export function isPeerIdString(value: string): value is `${number}` {
  return /^\d+$/.test(value);
}

export function peerIdFromBytes(bytes: Uint8Array): `${number}` {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const peerId = (view.getBigUint64(0, false) || 1n).toString();
  if (!isPeerIdString(peerId)) {
    throw new Error("Failed to derive a numeric peer ID.");
  }
  return peerId;
}

/**
 * Create a document with a fresh, random 64-bit numeric peer ID synchronously.
 * Used when rebuilding a document after discarding uncommitted local
 * operations so the replacement can install inside a serialized SQL mutation
 * without yielding a task turn.
 */
export function createFreshPeerDocument(): LoroDoc {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const doc = new LoroDoc();
  doc.setPeerId(peerIdFromBytes(bytes));
  recordChangeTimestamps(doc);
  return doc;
}
