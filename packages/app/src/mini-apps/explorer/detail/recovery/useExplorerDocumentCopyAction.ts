import type {
  ContainerDocumentLinks,
  DocumentSummary,
} from "@tearleads/client-sdk";
import { useCallback } from "react";

interface DocumentCopyActionParams {
  bumpDocumentListRevision: () => void;
  documentLinks: ContainerDocumentLinks;
  expandNode: (nodeId: string) => void;
  logError: (message: string | Error, cause?: unknown) => void;
  mergeDocumentSummary: (summary: DocumentSummary) => void;
  onDocumentLinksChanged: (changedContainerIds: Iterable<string>) => void;
  selectExplorerDocument: (localId: string, containerId: string) => void;
}

export function useExplorerDocumentCopyAction(
  params: DocumentCopyActionParams,
) {
  const {
    bumpDocumentListRevision,
    documentLinks,
    expandNode,
    logError,
    mergeDocumentSummary,
    onDocumentLinksChanged,
    selectExplorerDocument,
  } = params;
  return useCallback(
    async (sourceLocalId: string, targetContainerId: string) => {
      try {
        const result = await documentLinks.copyDocumentToContainer({
          sourceLocalId,
          targetContainerId,
        });
        if (!result) return null;
        mergeDocumentSummary(result.summary);
        bumpDocumentListRevision();
        onDocumentLinksChanged([targetContainerId]);
        expandNode(targetContainerId);
        selectExplorerDocument(result.summary.id, targetContainerId);
        return {
          skippedAttachmentNames: result.skippedAttachmentNames,
          summary: result.summary,
        };
      } catch (error) {
        logError("Failed to copy explorer document", error);
        return null;
      }
    },
    [
      bumpDocumentListRevision,
      documentLinks,
      expandNode,
      logError,
      mergeDocumentSummary,
      onDocumentLinksChanged,
      selectExplorerDocument,
    ],
  );
}
