import type { DocumentRow } from "@tearleads/client-sdk";

/** Every peer that a page can ask for: of the rows and of their cells. */
export function peersOfRows(
  rows: ReadonlyArray<DocumentRow>,
): ReadonlySet<string> {
  const peers = rows.flatMap((row) => [
    row.createdByPeer,
    row.updatedByPeer,
    ...Object.values(row.fieldEditors),
  ]);
  return new Set(peers.filter((peer) => peer !== null));
}
