import type { DocumentRow } from "@tearleads/client-sdk";
import { bytesToBase64 } from "@tearleads/encoding";

/** One row for each peer, which wrote all of it. */
export function rowsWrittenBy(...peers: string[]): DocumentRow[] {
  return peers.map((peer) => ({
    createdAt: "",
    createdBy: "",
    createdByPeer: peer,
    fieldEditors: {},
    fields: {},
    id: `row-${peer}`,
    updatedAt: "",
    updatedBy: "",
    updatedByPeer: peer,
  }));
}

/**
 * The text of a version, by how many operations of each peer it holds. Small
 * numbers only. The order of the peers shows in the text, not in the version.
 */
export function versionOf(
  ...counters: ReadonlyArray<readonly [peer: string, count: number]>
): string {
  return bytesToBase64(
    Uint8Array.from([
      counters.length,
      ...counters.flatMap(([peer, count]) => [Number(peer), count * 2]),
    ]),
  );
}
