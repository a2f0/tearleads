import type { ReconciliationHost } from "../../sync/reconciliation";

interface ReconciledDocumentContentPullHost {
  readonly requestRegisteredDocumentRemoteSync: (
    localId: string,
    documentId: string,
  ) => void;
}

function shouldForceDocument(
  force: boolean,
  documentIds: ReadonlySet<string> | undefined,
  documentId: string,
): boolean {
  return force && (!documentIds || documentIds.has(documentId));
}

/**
 * Routes forced reconciled summaries to already-open document stores.
 *
 * Passive discovery opens ordinary and system-container documents alike through
 * `startDiscoveredDocumentPrimer`, while `document_listing_revalidations` and
 * `requestOwedDocumentReads` wake loaded stores whose listed head or update
 * count moved. Only forced refreshes and targeted hints revalidate directly.
 */
export function createReconciledDocumentContentPuller(
  host: ReconciledDocumentContentPullHost,
): ReconciliationHost["requestDocumentContentPull"] {
  return (_containerId, documents, force, documentIds) => {
    if (!force) return;
    for (const document of documents) {
      if (
        document.documentId &&
        shouldForceDocument(force, documentIds, document.documentId)
      ) {
        host.requestRegisteredDocumentRemoteSync(
          document.id,
          document.documentId,
        );
      }
    }
  };
}
