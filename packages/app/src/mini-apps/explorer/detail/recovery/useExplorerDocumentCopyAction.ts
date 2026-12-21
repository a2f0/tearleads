import type {
  ContainerDocumentLinks,
  ContainerDocumentQueries,
  ContainerNode,
  DocumentSummary,
} from "@tearleads/client-sdk";
import { useCallback } from "react";
import { isExplorerOrphanedDocumentsId } from "../../../../stores/explorer/orphanedDocuments";
import { canWriteContainerNode } from "../../model/containerRules";

interface DocumentCopyActionParams {
  bumpDocumentListRevision: () => void;
  documentLinks: ContainerDocumentLinks;
  documentQueries: ContainerDocumentQueries;
  expandNode: (nodeId: string) => void;
  logError: (message: string | Error, cause?: unknown) => void;
  mergeDocumentSummary: (summary: DocumentSummary) => void;
  nodes: ReadonlyArray<ContainerNode>;
  onDocumentLinksChanged: (changedContainerIds: Iterable<string>) => void;
  selectExplorerDocument: (localId: string, containerId: string) => void;
}

function shouldAllowCrossOrganizationCopy(params: {
  nodes: ReadonlyArray<ContainerNode>;
  sourceSummary: DocumentSummary | null;
}): boolean {
  const { nodes, sourceSummary } = params;
  if (!sourceSummary || sourceSummary.containerId === null) return true;
  const sourceContainer = nodes.find(
    (node) => node.id === sourceSummary.containerId,
  );
  if (!sourceContainer) return true;
  return !nodes.some(
    (node) =>
      node.organizationId === sourceContainer.organizationId &&
      !isExplorerOrphanedDocumentsId(node.id) &&
      canWriteContainerNode(node),
  );
}

export function useExplorerDocumentCopyAction(
  params: DocumentCopyActionParams,
) {
  const {
    bumpDocumentListRevision,
    documentLinks,
    documentQueries,
    expandNode,
    logError,
    mergeDocumentSummary,
    nodes,
    onDocumentLinksChanged,
    selectExplorerDocument,
  } = params;
  return useCallback(
    async (sourceLocalId: string, targetContainerId: string) => {
      try {
        const sourceSummary =
          await documentQueries.loadDocumentSummary(sourceLocalId);
        const allowCrossOrganizationCopy = shouldAllowCrossOrganizationCopy({
          nodes,
          sourceSummary,
        });
        const result = await documentLinks.copyDocumentToContainer({
          allowCrossOrganizationCopy,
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
      documentQueries,
      expandNode,
      logError,
      mergeDocumentSummary,
      nodes,
      onDocumentLinksChanged,
      selectExplorerDocument,
    ],
  );
}
