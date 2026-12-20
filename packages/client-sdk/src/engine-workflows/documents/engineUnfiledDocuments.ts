import type { EngineClient } from "../../engine";
import { loadEngineDocumentSummary } from "./engineDocumentQueries";

/** Where an organization's new documents go; null until that is known. */
interface DocumentFolder {
  readonly containerId: string | null;
  readonly organizationId: string | null;
}

type LogError = (message: string, error: unknown) => void;

interface UnfiledDocuments {
  folder: DocumentFolder | null;
  /** The organization each document without a folder was made in. */
  readonly organizationByLocalId: Map<string, string | null>;
}

const unfiledByClient = new WeakMap<EngineClient, UnfiledDocuments>();

function unfiledDocuments(client: EngineClient): UnfiledDocuments {
  let unfiled = unfiledByClient.get(client);
  if (!unfiled) {
    unfiled = { folder: null, organizationByLocalId: new Map() };
    unfiledByClient.set(client, unfiled);
  }
  return unfiled;
}

async function fileDocument(
  client: EngineClient,
  localId: string,
  containerId: string,
): Promise<void> {
  const summary = await loadEngineDocumentSummary(client, localId);
  // Deleted, or filed by somebody else meanwhile: a document without a folder is
  // never uploaded, so one with a server id has had one. Should it be filed
  // after this look, the engine refuses a second folder for it.
  if (
    summary === null ||
    summary.containerId !== null ||
    summary.documentId !== null
  )
    return;
  await client.dispatch({
    method: "relinkDocument",
    params: { localId, targetContainerId: containerId },
  });
}

function fileWaitingDocuments(client: EngineClient, logError: LogError): void {
  const { folder, organizationByLocalId } = unfiledDocuments(client);
  const containerId = folder?.containerId;
  if (!folder || !containerId) return;
  for (const [localId, organizationId] of [...organizationByLocalId]) {
    if (organizationId !== folder.organizationId) continue;
    organizationByLocalId.delete(localId);
    void fileDocument(client, localId, containerId).catch((error: unknown) => {
      // The next change of the session tries again.
      organizationByLocalId.set(localId, organizationId);
      logError("Failed to file a document that waited for its folder", error);
    });
  }
}

/** Says where new documents go now, and files those that waited for it. */
export function setUnfiledDocumentFolder(
  client: EngineClient,
  folder: DocumentFolder | null,
  logError: LogError,
): void {
  unfiledDocuments(client).folder = folder;
  fileWaitingDocuments(client, logError);
}

/**
 * Keeps a document that was made before its organization's root was known. The
 * engine stores it without a folder and sends nothing; it goes into the root as
 * soon as that is verified. After a reload it stays in Recovery instead.
 */
export function fileDocumentWhenFolderIsKnown(
  client: EngineClient,
  document: {
    readonly localId: string;
    readonly organizationId: string | null;
  },
  logError: LogError,
): void {
  unfiledDocuments(client).organizationByLocalId.set(
    document.localId,
    document.organizationId,
  );
  fileWaitingDocuments(client, logError);
}
