import type { DocumentSnapshot } from "@tearleads/client-sdk";
import { pullDocument } from "./pullDocument";
import type { CliSession } from "./session";
import { discoverSeedDocuments } from "./verifySeedDownloads";

/**
 * Every document in the folders, as the API has it, by folder: each is pulled
 * once, however many of the folders hold it, and pulls never push.
 *
 * Discovery lists only what changed since the device's last listing, so this
 * is complete only on a session with no saved store, whose first listing of
 * each folder is a full one.
 */
export async function readFolderDocuments(
  session: CliSession,
  folderIds: readonly string[],
  deadline: AbortSignal,
): Promise<Map<string, DocumentSnapshot[]>> {
  const { sdk, tracer } = session;
  const pulled = new Map<string, DocumentSnapshot>();
  const byFolder = new Map<string, Map<string, DocumentSnapshot>>(
    folderIds.map((id) => [id, new Map()]),
  );
  for await (const { containerId, row } of discoverSeedDocuments(
    folderIds,
    (id, onPending) =>
      sdk.containerContents.discoverContainerDocuments(id, {
        onPendingDiscovery: (delay) => {
          tracer.event(`waiting ${delay} ms for document discovery in ${id}`);
          onPending(delay);
        },
      }),
    sdk.containerContents.documentQueries().listLinkedContainerIdsByDocumentIds,
    { signal: deadline },
  )) {
    const { documentId } = row;
    if (!documentId) continue;
    let snapshot = pulled.get(documentId);
    if (!snapshot) {
      // Traces name a document by position, never by its title.
      snapshot = await tracer.span(`read document ${pulled.size + 1}`, () =>
        pullDocument({
          containerId,
          deadline,
          documentId,
          includeBlobs: false,
          localId: row.id,
          session,
        }),
      );
      pulled.set(documentId, snapshot);
    }
    // A listing can return a document twice, such as one edited meanwhile.
    byFolder.get(containerId)?.set(documentId, snapshot);
  }
  session.assertNoFailures();
  return new Map(
    Array.from(byFolder, ([id, documents]) => [id, [...documents.values()]]),
  );
}
