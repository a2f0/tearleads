import type { ContainerNode, DocumentSummary } from "@tearleads/client-sdk";
import { useState } from "react";
import {
  CheckCircleIcon,
  LinkBreakIcon,
} from "../../../../components/icons/themedIcons";
import {
  MiniAppInfoSection,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import { isIgnorableDatabaseWorkerError } from "../../../../stores/explorer/documentRuntime";
import {
  EXPLORER_LABELS,
  getExplorerActivateLinkedContainerError,
  getExplorerDetachLinkedContainerError,
} from "../../labels";
import { canWriteContainerNode } from "../../model/containerRules";
import { compactId } from "../compactId";
import { ExplorerDetachLinkedContainerDialog } from "./ExplorerDetachLinkedContainerDialog";
import {
  type ExplorerInfoContainerAction,
  ExplorerInfoContainerList,
  ExplorerInfoContainerRow,
  getGoToContainerAction,
} from "./ExplorerInfoContainerRow";

interface LinkedContainerDetail {
  available: boolean;
  canWrite: boolean;
  icon: string | null;
  id: string;
  isActive: boolean;
  label: string;
}

export function getLinkedContainerDetails(
  nodes: ReadonlyArray<ContainerNode>,
  linkedContainerIds: ReadonlyArray<string>,
  activeContainerId: string | null = null,
): ReadonlyArray<LinkedContainerDetail> {
  const nodesById = new Map<string, ContainerNode>();
  for (const node of nodes) {
    if (!nodesById.has(node.id)) {
      nodesById.set(node.id, node);
    }
  }

  return linkedContainerIds.map((linkedContainerId) => {
    const linkedContainer = nodesById.get(linkedContainerId);

    return {
      available: linkedContainer !== undefined,
      id: linkedContainerId,
      canWrite: canWriteContainerNode(linkedContainer),
      icon: linkedContainer?.icon ?? null,
      isActive: linkedContainerId === activeContainerId,
      label: linkedContainer?.name ?? compactId(linkedContainerId),
    };
  });
}

type DocumentLinkMutation = (
  documentId: string,
  containerId: string,
) => Promise<DocumentSummary | null>;

/** Runs a link change for one row, which stays busy until it settles. */
async function runLinkedContainerAction(params: {
  failureLogMessage: string;
  getFailureLabel: (containerLabel: string) => string;
  linkedContainer: LinkedContainerDetail;
  logError: (message: string | Error, cause?: unknown) => void;
  mutate: DocumentLinkMutation;
  selectedDocumentId: string;
  setActionError: (error: string | null) => void;
  setBusyContainerId: (containerId: string | null) => void;
}) {
  const { linkedContainer, setActionError, setBusyContainerId } = params;
  const showFailure = () =>
    setActionError(params.getFailureLabel(linkedContainer.label));

  setActionError(null);
  setBusyContainerId(linkedContainer.id);
  try {
    const changedDocument = await params.mutate(
      params.selectedDocumentId,
      linkedContainer.id,
    );
    if (!changedDocument) {
      showFailure();
    }
  } catch (error: unknown) {
    if (!isIgnorableDatabaseWorkerError(error)) {
      params.logError(params.failureLogMessage, error);
    }
    showFailure();
  } finally {
    setBusyContainerId(null);
  }
}

interface LinkedContainerRowParams {
  activateLinkedContainer: DocumentLinkMutation;
  actionBusy: boolean;
  activatingContainerId: string | null;
  canActivateSelectedDocument: boolean;
  canUnlinkSelectedDocument: boolean;
  linkedContainer: LinkedContainerDetail;
  logError: (message: string | Error, cause?: unknown) => void;
  requestDetach: (linkedContainer: LinkedContainerDetail) => void;
  selectedDocumentId: string;
  setActionError: (error: string | null) => void;
  setActivatingContainerId: (containerId: string | null) => void;
  setSelectedId: (id: string | null) => void;
  showActivationControls: boolean;
}

function getMakeActiveAction(
  params: LinkedContainerRowParams,
): ExplorerInfoContainerAction | null {
  const { actionBusy, linkedContainer } = params;
  if (!params.showActivationControls || linkedContainer.isActive) {
    return null;
  }

  return {
    disabled: !params.canActivateSelectedDocument || actionBusy,
    icon: CheckCircleIcon,
    id: "make-active",
    label:
      params.activatingContainerId === linkedContainer.id
        ? EXPLORER_LABELS.linkedContainerActivatingAction
        : EXPLORER_LABELS.linkedContainerMakeActiveAction,
    onSelect: () => {
      if (actionBusy) {
        return;
      }

      void runLinkedContainerAction({
        failureLogMessage: "Failed to activate the linked explorer container",
        getFailureLabel: getExplorerActivateLinkedContainerError,
        linkedContainer,
        logError: params.logError,
        mutate: params.activateLinkedContainer,
        selectedDocumentId: params.selectedDocumentId,
        setActionError: params.setActionError,
        setBusyContainerId: params.setActivatingContainerId,
      });
    },
  };
}

function getLinkedContainerActions(
  params: LinkedContainerRowParams,
): ReadonlyArray<ExplorerInfoContainerAction> {
  const { actionBusy, linkedContainer } = params;
  const makeActive = getMakeActiveAction(params);

  return [
    getGoToContainerAction({
      available: linkedContainer.available,
      containerId: linkedContainer.id,
      setSelectedId: params.setSelectedId,
    }),
    ...(makeActive ? [makeActive] : []),
    {
      disabled:
        !params.canUnlinkSelectedDocument ||
        !linkedContainer.canWrite ||
        actionBusy,
      icon: LinkBreakIcon,
      id: "detach",
      label: EXPLORER_LABELS.linkedContainerDetachMenuAction,
      onSelect: () => {
        if (!actionBusy) {
          params.requestDetach(linkedContainer);
        }
      },
    },
  ];
}

function LinkedContainerRow(params: LinkedContainerRowParams) {
  const { linkedContainer } = params;

  return (
    <ExplorerInfoContainerRow
      actions={getLinkedContainerActions(params)}
      containerId={linkedContainer.id}
      icon={linkedContainer.icon}
      label={linkedContainer.label}
      trailing={
        params.showActivationControls && linkedContainer.isActive ? (
          <span className="explorer-linked-container-badge">
            {EXPLORER_LABELS.linkedContainerActiveBadge}
          </span>
        ) : null
      }
    />
  );
}

export function ExplorerLinkedContainerSection(params: {
  activeContainerId: string | null;
  activateLinkedContainer: DocumentLinkMutation;
  canActivateSelectedDocument: boolean;
  canUnlinkSelectedDocument: boolean;
  linkedContainerIds: ReadonlyArray<string>;
  logError: (message: string | Error, cause?: unknown) => void;
  nodes: ReadonlyArray<ContainerNode>;
  selectedDocumentId: string;
  setSelectedId: (id: string | null) => void;
  showActivationControls: boolean;
  unlinkDocument: DocumentLinkMutation;
}) {
  const { logError, selectedDocumentId, unlinkDocument } = params;
  const [actionError, setActionError] = useState<string | null>(null);
  const [activatingContainerId, setActivatingContainerId] = useState<
    string | null
  >(null);
  const [unlinkingContainerId, setUnlinkingContainerId] = useState<
    string | null
  >(null);
  const [detachCandidate, setDetachCandidate] =
    useState<LinkedContainerDetail | null>(null);
  const linkedContainers = getLinkedContainerDetails(
    params.nodes,
    params.linkedContainerIds,
    params.activeContainerId,
  );
  const actionBusy =
    activatingContainerId !== null || unlinkingContainerId !== null;

  return (
    <MiniAppInfoSection
      className="explorer-linked-container-section"
      heading={EXPLORER_LABELS.linkedContainersHeading}
    >
      <MiniAppStatus>{EXPLORER_LABELS.linkedContainersHint}</MiniAppStatus>
      {linkedContainers.length === 0 ? (
        <MiniAppStatus>{EXPLORER_LABELS.linkedContainersEmpty}</MiniAppStatus>
      ) : (
        <ExplorerInfoContainerList
          aria-label={EXPLORER_LABELS.linkedContainersHeading}
        >
          {linkedContainers.map((linkedContainer) => (
            <LinkedContainerRow
              actionBusy={actionBusy}
              activateLinkedContainer={params.activateLinkedContainer}
              activatingContainerId={activatingContainerId}
              canActivateSelectedDocument={params.canActivateSelectedDocument}
              canUnlinkSelectedDocument={params.canUnlinkSelectedDocument}
              key={linkedContainer.id}
              linkedContainer={linkedContainer}
              logError={logError}
              requestDetach={setDetachCandidate}
              selectedDocumentId={selectedDocumentId}
              setActionError={setActionError}
              setActivatingContainerId={setActivatingContainerId}
              setSelectedId={params.setSelectedId}
              showActivationControls={params.showActivationControls}
            />
          ))}
        </ExplorerInfoContainerList>
      )}
      {actionError ? (
        <MiniAppStatus as="span" tone="error">
          {actionError}
        </MiniAppStatus>
      ) : null}
      {detachCandidate ? (
        <ExplorerDetachLinkedContainerDialog
          busy={unlinkingContainerId !== null}
          containerLabel={detachCandidate.label}
          onCancel={() => setDetachCandidate(null)}
          onConfirm={() => {
            void runLinkedContainerAction({
              failureLogMessage:
                "Failed to detach the linked explorer container",
              getFailureLabel: getExplorerDetachLinkedContainerError,
              linkedContainer: detachCandidate,
              logError,
              mutate: unlinkDocument,
              selectedDocumentId,
              setActionError,
              setBusyContainerId: setUnlinkingContainerId,
            }).finally(() => setDetachCandidate(null));
          }}
        />
      ) : null}
    </MiniAppInfoSection>
  );
}
