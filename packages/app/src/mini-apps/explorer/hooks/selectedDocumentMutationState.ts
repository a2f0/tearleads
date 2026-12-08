import { isContainerUnderTrash } from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import type { ContainerNode, DocumentSummary } from "@tearleads/client-sdk";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { RuntimeSnapshot } from "../../../providers/sdk/TearleadsProvider";
import { canWriteDeleteToTrashTarget } from "../../../stores/systemContainerTrash";
import {
  canMutateDocumentByIdentity,
  canPurgeDocumentFromContainerNode,
  canWriteContainerNode,
  canWriteDocumentSummary,
  type ExplorerContainerRulesContext,
} from "../model/containerRules";
import type { MoveTargetOption } from "../model/targetOptions";

interface SelectedDocumentMutationStateParams {
  appData: {
    auth: Pick<RuntimeSnapshot["auth"], "isAuthenticated">;
    infra: Pick<RuntimeSnapshot["infra"], "dbStatus">;
    state: Pick<RuntimeSnapshot["state"], "online">;
  };
  canResolveTrashContainer: boolean;
  nodes: ReadonlyArray<ContainerNode>;
  rulesContext: ExplorerContainerRulesContext;
  selectedDocument: DocumentSummary | undefined;
  selectedDocumentLinkTargetOptions: ReadonlyArray<MoveTargetOption>;
  selectedDocumentLinkedContainerIds: ReadonlyArray<string>;
  selectedDocumentMoveTargetOptions: ReadonlyArray<MoveTargetOption>;
  trashContainerId: string | null;
  trashSystemSlot: ContainerSystemSlot | null;
}

export function getSelectedDocumentMutationState(
  params: SelectedDocumentMutationStateParams,
) {
  const { appData, nodes, rulesContext, selectedDocument } = params;
  const canActivateSelectedDocument =
    appData.infra.dbStatus === "ready" && !!selectedDocument?.documentId;
  const selectedDocumentContainer = nodes.find(
    (node) => node.id === selectedDocument?.containerId,
  );
  const selectedDocumentWritable = canWriteDocumentSummary(selectedDocument);
  const selectedDocumentContainerWritable =
    selectedDocument?.containerId === null ||
    canWriteContainerNode(selectedDocumentContainer);
  const canMutateSelectedDocument =
    canActivateSelectedDocument &&
    selectedDocumentWritable &&
    appData.auth.isAuthenticated &&
    appData.state.online;
  const canMutateUnsyncedSelectedDocument =
    appData.infra.dbStatus === "ready" &&
    selectedDocument?.documentId === null &&
    selectedDocumentWritable;
  const canMoveSelectedDocument =
    appData.infra.dbStatus === "ready" &&
    selectedDocument !== undefined &&
    selectedDocumentWritable &&
    selectedDocumentContainerWritable &&
    canMutateDocumentByIdentity(rulesContext, selectedDocument);
  const canDeleteContainerScopedDocument =
    canMoveSelectedDocument &&
    selectedDocument !== undefined &&
    selectedDocument.containerId !== null;

  const trashLookup = {
    containerId: selectedDocument?.containerId ?? null,
    currentOrganizationId: rulesContext.currentOrganizationId,
    nodes,
    trashSystemSlot: params.trashSystemSlot,
  };
  const selectedDocumentUnderTrash = isContainerUnderTrash(
    nodes,
    trashLookup.containerId,
    trashLookup,
  );
  return {
    canDeleteSelectedDocument:
      canDeleteContainerScopedDocument &&
      params.canResolveTrashContainer &&
      selectedDocument.containerId !== params.trashContainerId &&
      !selectedDocumentUnderTrash &&
      canWriteDeleteToTrashTarget(trashLookup),
    canLinkSelectedDocument:
      canActivateSelectedDocument &&
      selectedDocumentWritable &&
      selectedDocumentContainerWritable &&
      params.selectedDocumentLinkTargetOptions.length > 0,
    canMoveSelectedDocument:
      canMoveSelectedDocument &&
      params.selectedDocumentMoveTargetOptions.length > 0,
    canPurgeSelectedDocument:
      (canMutateSelectedDocument || canMutateUnsyncedSelectedDocument) &&
      params.canResolveTrashContainer &&
      selectedDocumentWritable &&
      canPurgeDocumentFromContainerNode(
        selectedDocument,
        selectedDocumentContainer,
      ) &&
      canMutateDocumentByIdentity(rulesContext, selectedDocument) &&
      selectedDocumentUnderTrash,
    canUnlinkSelectedDocument:
      canMutateSelectedDocument &&
      params.selectedDocumentLinkedContainerIds.length > 1,
  };
}
