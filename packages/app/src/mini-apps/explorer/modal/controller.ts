import type { ContainerNode, DocumentSummary } from "@tearleads/client-sdk";
import type { FormEvent } from "react";
import { useCallback, useMemo, useRef, useState } from "react";
import { isIgnorableDatabaseWorkerError } from "../../../stores/explorer/documentRuntime";
import type { ExplorerContainerRulesContext } from "../model/containerRules";
import {
  createExplorerTargetLookups,
  getDocumentCopyTargetOptions,
  getDocumentLinkedContainerIds,
  getDocumentLinkTargetOptions,
  getDocumentMoveTargetOptions,
  getMoveTargetOptions,
} from "../model/targetOptions";
import {
  type ExplorerModalSubmitParams,
  submitExplorerModalAction,
} from "./actions";
import { getExplorerModalError, getExplorerModalLog } from "./labels";
import { clearExplorerModalState, useExplorerModalOpeners } from "./openers";
import type {
  ExplorerModalController,
  ExplorerModalControllerParams,
  ExplorerModalState,
} from "./types";

function useExplorerModalState(
  canShareWithPeer: boolean,
  nodes: ReadonlyArray<ContainerNode>,
  documentSummaries: ReadonlyArray<DocumentSummary>,
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>,
  rulesContext: ExplorerContainerRulesContext,
) {
  const [modalState, setModalState] = useState<ExplorerModalState | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [backgroundActionError, setBackgroundActionError] = useState<
    string | null
  >(null);
  const [isSubmittingModal, setIsSubmittingModal] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [draftTargetContainerId, setDraftTargetContainerId] = useState("");
  const nameInputRef = useRef<HTMLInputElement>(null);
  const targetSelectRef = useRef<HTMLButtonElement>(null);
  const targetLookups = useMemo(
    () => createExplorerTargetLookups(nodes, documentSummaries),
    [documentSummaries, nodes],
  );
  const clearModal = useCallback(() => {
    clearExplorerModalState(
      setModalState,
      setModalError,
      setDraftName,
      setDraftTargetContainerId,
    );
  }, []);

  const closeModal = useCallback(() => {
    if (!isSubmittingModal) {
      clearModal();
    }
  }, [clearModal, isSubmittingModal]);
  const openers = useExplorerModalOpeners({
    canShareWithPeer,
    linkedContainerIdsByDocumentId,
    nodes,
    rulesContext,
    setDraftName,
    setDraftTargetContainerId,
    setModalError,
    setModalState,
    targetLookups,
  });

  return {
    ...openers,
    backgroundActionError,
    clearModal,
    closeModal,
    draftName,
    draftTargetContainerId,
    isSubmittingModal,
    modalError,
    modalState,
    nameInputRef,
    targetLookups,
    targetSelectRef,
    setDraftName,
    setDraftTargetContainerId,
    setBackgroundActionError,
    setIsSubmittingModal,
    setModalError,
  };
}

interface ExplorerModalSubmitControllerParams
  extends ExplorerModalSubmitParams {
  isSubmittingModal: boolean;
  setIsSubmittingModal: (value: boolean) => void;
  setBackgroundActionError: (error: string | null) => void;
}

function useExplorerModalSubmit(params: ExplorerModalSubmitControllerParams) {
  const {
    isSubmittingModal,
    modalState,
    setBackgroundActionError,
    setIsSubmittingModal,
    setModalError,
  } = params;

  return useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (!modalState || isSubmittingModal) {
        return;
      }

      setModalError(null);
      setBackgroundActionError(null);
      setIsSubmittingModal(true);

      try {
        // The controller params are a structural superset of the submit params,
        // so the dispatcher takes them as-is.
        await submitExplorerModalAction(params);
      } catch (error: unknown) {
        if (!isIgnorableDatabaseWorkerError(error)) {
          params.logError(getExplorerModalLog(modalState.mode), error);
        }
        setModalError(getExplorerModalError(modalState.mode, error));
      } finally {
        setIsSubmittingModal(false);
      }
    },
    [
      isSubmittingModal,
      modalState,
      params,
      setBackgroundActionError,
      setIsSubmittingModal,
      setModalError,
    ],
  );
}

export function useExplorerModalController(
  params: ExplorerModalControllerParams,
): ExplorerModalController {
  const modalState = useExplorerModalState(
    params.canShareWithPeer,
    params.nodes,
    params.documentSummaries,
    params.linkedContainerIdsByDocumentId,
    params.rulesContext,
  );
  const moveTargetOptions = useMemo(() => {
    if (modalState.modalState?.mode === "move") {
      return getMoveTargetOptions(
        params.nodes,
        modalState.modalState.nodeId,
        modalState.targetLookups,
        params.rulesContext,
      );
    }

    if (modalState.modalState?.mode === "link-document") {
      const { documentLocalId } = modalState.modalState;
      return getDocumentLinkTargetOptions(
        params.nodes,
        documentLocalId,
        getDocumentLinkedContainerIds({
          document:
            modalState.targetLookups.documentSummariesById.get(documentLocalId),
          linkedContainerIdsByDocumentId: params.linkedContainerIdsByDocumentId,
        }),
        modalState.targetLookups,
        params.rulesContext,
      );
    }

    if (modalState.modalState?.mode === "copy-document") {
      return getDocumentCopyTargetOptions(
        params.nodes,
        modalState.modalState.documentLocalId,
        modalState.targetLookups,
        params.rulesContext,
      );
    }

    if (modalState.modalState?.mode === "move-document") {
      return getDocumentMoveTargetOptions(
        params.nodes,
        modalState.modalState.documentLocalId,
        modalState.targetLookups,
        params.rulesContext,
        params.linkedContainerIdsByDocumentId,
        { excludeTrash: modalState.modalState.excludeTrash },
      );
    }

    return [];
  }, [
    modalState.modalState,
    modalState.targetLookups,
    params.linkedContainerIdsByDocumentId,
    params.nodes,
    params.rulesContext,
  ]);
  const handleModalSubmit = useExplorerModalSubmit({
    ...params,
    clearModal: modalState.clearModal,
    draftName: modalState.draftName,
    draftTargetContainerId: modalState.draftTargetContainerId,
    isSubmittingModal: modalState.isSubmittingModal,
    modalState: modalState.modalState,
    setBackgroundActionError: modalState.setBackgroundActionError,
    setIsSubmittingModal: modalState.setIsSubmittingModal,
    setModalError: modalState.setModalError,
  });

  return {
    ...modalState,
    handleModalSubmit,
    moveTargetOptions,
  };
}
