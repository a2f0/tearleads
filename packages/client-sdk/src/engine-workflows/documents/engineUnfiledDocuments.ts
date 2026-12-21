import type { EngineClient } from "../../engine";
import {
  type DocumentFolder,
  type DocumentFoldersState,
  type FilingTarget,
  filingTargetOf,
  INITIAL_DOCUMENT_FOLDERS,
  isBindingCurrent,
  isTargetCurrent,
  transitionDocumentFolders,
} from "./engineDocumentFoldersMachine";
import { loadEngineDocumentSummary } from "./engineDocumentQueries";

type LogError = (message: string, error: unknown) => void;

interface WaitingDocument {
  readonly hasFailed: boolean;
  /** The organization it was made in; null before any session was there. */
  readonly organizationId: string | null;
}

interface UnfiledDocuments {
  folders: DocumentFoldersState;
  /** Without those that are being filed right now. */
  readonly waiting: Map<string, WaitingDocument>;
}

const unfiledByClient = new WeakMap<EngineClient, UnfiledDocuments>();

function unfiledDocuments(client: EngineClient): UnfiledDocuments {
  let unfiled = unfiledByClient.get(client);
  if (!unfiled) {
    unfiled = { folders: INITIAL_DOCUMENT_FOLDERS, waiting: new Map() };
    unfiledByClient.set(client, unfiled);
  }
  return unfiled;
}

/** Files a document, or returns false when it has to wait for a new folder. */
async function fileDocument(
  client: EngineClient,
  localId: string,
  target: FilingTarget,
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
  if (!isTargetCurrent(unfiledDocuments(client).folders, target)) return false;
  await client.dispatch({
    method: "relinkDocument",
    params: { localId, targetContainerId: target.containerId },
  });
  return true;
}

function fileWaitingDocuments(client: EngineClient, logError: LogError): void {
  const unfiled = unfiledDocuments(client);
  const { waiting } = unfiled;
  for (const [localId, document] of [...waiting]) {
    const target = filingTargetOf(unfiled.folders, document.organizationId);
    if (!target) continue;
    waiting.delete(localId);
    void fileDocument(client, localId, target).then(
      (isSettled) => {
        if (isSettled) return;
        waiting.set(localId, document);
        fileWaitingDocuments(client, logError);
      },
      (error: unknown) => {
        // The next change of the session or of the folders tries again. An
        // error while the engine goes away says nothing about the document.
        const isFailure = isBindingCurrent(unfiled.folders, target);
        waiting.set(localId, {
          ...document,
          hasFailed: document.hasFailed || isFailure,
        });
        if (isFailure && !document.hasFailed)
          logError(
            "Failed to file a document that waited for its folder",
            error,
          );
        if (!isFailure) fileWaitingDocuments(client, logError);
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
  const unfiled = unfiledDocuments(client);
  unfiled.folders = transitionDocumentFolders(
    unfiled.folders,
    folder ? { folder, type: "folder-set" } : { type: "unbound" },
  );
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
