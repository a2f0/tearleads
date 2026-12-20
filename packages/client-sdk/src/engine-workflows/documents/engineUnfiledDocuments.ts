import type { EngineClient } from "../../engine";
import { loadEngineDocumentSummary } from "./engineDocumentQueries";

/** Where an organization's new documents go; null until that is known. */
interface DocumentFolder {
  readonly containerId: string | null;
  readonly organizationId: string | null;
}

type LogError = (message: string, error: unknown) => void;

interface WaitingDocument {
  readonly hasFailed: boolean;
  /** The organization it was made in. */
  readonly organizationId: string | null;
}

interface UnfiledDocuments {
  folder: DocumentFolder | null;
  readonly waiting: Map<string, WaitingDocument>;
}

const unfiledByClient = new WeakMap<EngineClient, UnfiledDocuments>();

function unfiledDocuments(client: EngineClient): UnfiledDocuments {
  let unfiled = unfiledByClient.get(client);
  if (!unfiled) {
    unfiled = { folder: null, waiting: new Map() };
    unfiledByClient.set(client, unfiled);
  }
  return unfiled;
}

/**
 * Whether `containerId` stopped being where the organization's documents go. A
 * switch to another organization does not change that.
 */
function isFolderReplaced(
  client: EngineClient,
  organizationId: string | null,
  containerId: string,
): boolean {
  const { folder } = unfiledDocuments(client);
  return (
    folder === null ||
    (folder.organizationId === organizationId &&
      folder.containerId !== containerId)
  );
}

/** Files a document, or returns false when it has to wait for a new folder. */
async function fileDocument(
  client: EngineClient,
  localId: string,
  organizationId: string | null,
  containerId: string,
): Promise<boolean> {
  const summary = await loadEngineDocumentSummary(client, localId);
  // Deleted, or filed by somebody else meanwhile: a document without a folder is
  // never uploaded, so one with a server id has had one. Should it be filed
  // after this look, the engine refuses a second folder for it.
  if (
    summary === null ||
    summary.containerId !== null ||
    summary.documentId !== null
  )
    return true;
  if (isFolderReplaced(client, organizationId, containerId)) return false;
  await client.dispatch({
    method: "relinkDocument",
    params: { localId, targetContainerId: containerId },
  });
  return true;
}

function fileWaitingDocuments(client: EngineClient, logError: LogError): void {
  const unfiled = unfiledDocuments(client);
  const { folder, waiting } = unfiled;
  const containerId = folder?.containerId;
  if (!folder || !containerId) return;
  for (const [localId, document] of [...waiting]) {
    const { hasFailed, organizationId } = document;
    if (organizationId !== folder.organizationId) continue;
    waiting.delete(localId);
    void fileDocument(client, localId, organizationId, containerId).then(
      (isSettled) => {
        if (isSettled) return;
        waiting.set(localId, document);
        fileWaitingDocuments(client, logError);
      },
      (error: unknown) => {
        // The next change of the session or of the folders tries again. An
        // error while the engine goes away says nothing about the document.
        const isFailure = unfiled.folder !== null;
        waiting.set(localId, {
          hasFailed: hasFailed || isFailure,
          organizationId,
        });
        if (isFailure && !hasFailed)
          logError(
            "Failed to file a document that waited for its folder",
            error,
          );
      },
    );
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
  unfiledDocuments(client).waiting.set(document.localId, {
    hasFailed: false,
    organizationId: document.organizationId,
  });
  fileWaitingDocuments(client, logError);
}
