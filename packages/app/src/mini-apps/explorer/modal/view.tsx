import { type RefObject, useEffect, useId, useRef } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppField,
  MiniAppInput,
  MiniAppModalBackdrop,
  MiniAppModalForm,
  MiniAppModalHighlight,
  MiniAppModalPanel,
  MiniAppStatus,
  useModalEscapeAndFocusRestore,
} from "../../../components/mini-app/MiniAppLayout";
import { EXPLORER_LABELS } from "../labels";
import type { MoveTargetOption } from "../model/targetOptions";
import { ExplorerTargetSelect } from "./ExplorerTargetSelect";
import {
  getExplorerModalSubmitLabel,
  getExplorerModalTitle,
  isExplorerModalSubmitDisabled,
} from "./labels";
import type { ExplorerModalController, ExplorerModalState } from "./types";

function ExplorerModalBody(params: {
  draftName: string;
  draftTargetContainerId: string;
  isSubmittingModal: boolean;
  modalState: ExplorerModalState;
  moveTargetOptions: ReadonlyArray<MoveTargetOption>;
  nameInputRef: RefObject<HTMLInputElement | null>;
  peerUserId: string | null;
  setDraftName: (value: string) => void;
  setDraftTargetContainerId: (value: string) => void;
  setModalError: (error: string | null) => void;
  targetSelectRef: RefObject<HTMLButtonElement | null>;
}) {
  const {
    draftName,
    draftTargetContainerId,
    isSubmittingModal,
    modalState,
    moveTargetOptions,
    nameInputRef,
    peerUserId,
    setDraftName,
    setDraftTargetContainerId,
    setModalError,
    targetSelectRef,
  } = params;

  if (modalState.mode === "purge") {
    return (
      <MiniAppStatus>
        Permanently delete this folder and everything inside it? Documents also
        kept in another folder are removed from here but preserved there. This
        cannot be undone.
      </MiniAppStatus>
    );
  }

  if (modalState.mode === "discard-local-document") {
    return (
      <MiniAppStatus>
        {modalState.discardKind === "local-edits"
          ? EXPLORER_LABELS.writeQueueDiscardConfirmBody
          : EXPLORER_LABELS.writeQueueDiscardLocalCopyConfirmBody}
      </MiniAppStatus>
    );
  }

  if (modalState.mode === "empty-trash") {
    return (
      <MiniAppStatus>{EXPLORER_LABELS.emptyTrashConfirmBody}</MiniAppStatus>
    );
  }

  if (modalState.mode === "share-peer") {
    return (
      <MiniAppStatus>
        {peerUserId ? (
          <>
            Share this container with peer user{" "}
            <MiniAppModalHighlight>{peerUserId}</MiniAppModalHighlight>?
          </>
        ) : (
          "No peer user is available."
        )}
      </MiniAppStatus>
    );
  }

  if (
    modalState.mode === "copy-document" ||
    modalState.mode === "link-document" ||
    modalState.mode === "move" ||
    modalState.mode === "move-document"
  ) {
    return (
      <div className="mini-app-field">
        <span>Destination</span>
        <ExplorerTargetSelect
          ariaLabel="Destination container"
          disabled={isSubmittingModal}
          onChange={(value) => {
            setModalError(null);
            setDraftTargetContainerId(value);
          }}
          options={moveTargetOptions}
          selectRef={targetSelectRef}
          value={draftTargetContainerId}
        />
      </div>
    );
  }

  return (
    <MiniAppField>
      <span>Name</span>
      <MiniAppInput
        ref={nameInputRef}
        aria-label="Container name"
        disabled={isSubmittingModal}
        value={draftName}
        onChange={(event) => {
          setModalError(null);
          setDraftName(event.target.value);
        }}
      />
    </MiniAppField>
  );
}

function isNameInputModalMode(modalState: ExplorerModalState): boolean {
  return modalState.mode === "create-child" || modalState.mode === "rename";
}

function isTargetSelectModalMode(modalState: ExplorerModalState): boolean {
  return (
    modalState.mode === "copy-document" ||
    modalState.mode === "link-document" ||
    modalState.mode === "move" ||
    modalState.mode === "move-document"
  );
}

function getExplorerModalInitialFocusRef(params: {
  cancelButtonRef: RefObject<HTMLButtonElement | null>;
  modalState: ExplorerModalState;
  nameInputRef: RefObject<HTMLInputElement | null>;
  targetSelectRef: RefObject<HTMLButtonElement | null>;
}): RefObject<HTMLElement | null> {
  if (isNameInputModalMode(params.modalState)) {
    return params.nameInputRef;
  }
  if (isTargetSelectModalMode(params.modalState)) {
    return params.targetSelectRef;
  }
  return params.cancelButtonRef;
}

function ExplorerModalActions(params: {
  cancelButtonRef: RefObject<HTMLButtonElement | null>;
  closeModal: () => void;
  draftName: string;
  draftTargetContainerId: string;
  isSubmittingModal: boolean;
  modalState: ExplorerModalState;
  peerUserId: string | null;
}) {
  const {
    cancelButtonRef,
    closeModal,
    draftName,
    draftTargetContainerId,
    isSubmittingModal,
    modalState,
    peerUserId,
  } = params;

  return (
    <MiniAppActions>
      <MiniAppButton
        ref={cancelButtonRef}
        disabled={isSubmittingModal}
        onClick={closeModal}
      >
        Cancel
      </MiniAppButton>
      <MiniAppButton
        type="submit"
        variant={
          modalState.mode === "discard-local-document" ? "danger" : undefined
        }
        disabled={isExplorerModalSubmitDisabled({
          draftName,
          draftTargetContainerId,
          isSubmittingModal,
          modalState,
          peerUserId,
        })}
      >
        {getExplorerModalSubmitLabel(modalState, isSubmittingModal)}
      </MiniAppButton>
    </MiniAppActions>
  );
}

type ExplorerModalLayerProps = Pick<
  ExplorerModalController,
  | "closeModal"
  | "draftName"
  | "draftTargetContainerId"
  | "handleModalSubmit"
  | "isSubmittingModal"
  | "modalError"
  | "modalState"
  | "moveTargetOptions"
  | "nameInputRef"
  | "targetSelectRef"
> & {
  peerUserId: string | null;
  setDraftName: (value: string) => void;
  setDraftTargetContainerId: (value: string) => void;
  setModalError: (error: string | null) => void;
};

function ExplorerModalDialog(
  params: Omit<ExplorerModalLayerProps, "modalState"> & {
    modalState: ExplorerModalState;
  },
) {
  const {
    closeModal,
    isSubmittingModal,
    modalState,
    nameInputRef,
    targetSelectRef,
  } = params;
  const titleId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const initialFocusRef = getExplorerModalInitialFocusRef({
    cancelButtonRef,
    modalState,
    nameInputRef,
    targetSelectRef,
  });

  useModalEscapeAndFocusRestore(closeModal, initialFocusRef, {
    escapeDisabled: isSubmittingModal,
  });

  useEffect(() => {
    if (isNameInputModalMode(modalState)) {
      nameInputRef.current?.select();
      return;
    }
    if (
      isTargetSelectModalMode(modalState) &&
      targetSelectRef.current?.disabled
    ) {
      cancelButtonRef.current?.focus();
    }
  }, [modalState, nameInputRef, targetSelectRef]);

  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        role="dialog"
        aria-labelledby={titleId}
        aria-modal="true"
      >
        <MiniAppModalForm onSubmit={params.handleModalSubmit}>
          <h2 id={titleId}>{getExplorerModalTitle(modalState)}</h2>
          <ExplorerModalBody
            draftName={params.draftName}
            draftTargetContainerId={params.draftTargetContainerId}
            isSubmittingModal={isSubmittingModal}
            modalState={modalState}
            moveTargetOptions={params.moveTargetOptions}
            nameInputRef={nameInputRef}
            peerUserId={params.peerUserId}
            setDraftName={params.setDraftName}
            setDraftTargetContainerId={params.setDraftTargetContainerId}
            setModalError={params.setModalError}
            targetSelectRef={targetSelectRef}
          />
          {params.modalError && (
            <MiniAppStatus tone="error">{params.modalError}</MiniAppStatus>
          )}
          <ExplorerModalActions
            cancelButtonRef={cancelButtonRef}
            closeModal={closeModal}
            draftName={params.draftName}
            draftTargetContainerId={params.draftTargetContainerId}
            isSubmittingModal={isSubmittingModal}
            modalState={modalState}
            peerUserId={params.peerUserId}
          />
        </MiniAppModalForm>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

export function ExplorerModalLayer(params: ExplorerModalLayerProps) {
  if (!params.modalState) {
    return null;
  }

  return <ExplorerModalDialog {...params} modalState={params.modalState} />;
}
