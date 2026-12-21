import type {
  ContainerDocumentObjectSyncState,
  ContainerNode,
} from "@tearleads/client-sdk";
import { useState } from "react";
import {
  MiniAppButton,
  MiniAppNoticeBanner,
} from "../../../../components/mini-app/MiniAppLayout";
import {
  type DocumentAttentionBanner,
  type DocumentBannerActionId,
  getDocumentAttentionActionLabel,
} from "../../shared/syncAttentionPresentation";
import { WriteQueueConfirmDialog } from "../sync/ExplorerWriteQueueConfirmDialog";
import {
  formatHeldPlacePathFromNodes,
  getDocumentWriteQueueEntryKey,
  getMoveReturnPath,
} from "../sync/writeQueueItems";
import type { ExplorerRecoveryActions } from "./useExplorerRecoveryDocumentActions";

export interface ExplorerDocumentBannerControls {
  readonly canMove: boolean;
  readonly canSaveCopy: boolean;
  readonly openCopyDocumentModal: (localId: string) => void;
  readonly openDiscardLocalDocumentModal: (
    localId: string,
    discardKind?: "local-edits" | "local-copy",
  ) => void;
  readonly openMoveDocumentModal: (localId: string) => void;
  readonly openRestoreDocumentModal: (localId: string) => void;
  readonly openWriteQueueEntryRoute: (entryKey: string) => void;
  readonly recoveryActions: ExplorerRecoveryActions;
}

function runDocumentBannerAction(
  actionId: DocumentBannerActionId,
  controls: ExplorerDocumentBannerControls,
  documentId: string,
): void {
  switch (actionId) {
    case "restore":
      controls.openRestoreDocumentModal(documentId);
      return;
    case "move-to-folder":
      controls.openMoveDocumentModal(documentId);
      return;
    case "save-copy":
      controls.openCopyDocumentModal(documentId);
      return;
    case "retry-sync":
      void controls.recoveryActions.retryDocumentSync(documentId);
      return;
    case "confirm-held-place":
      return;
    case "cancel-move":
      void controls.recoveryActions.cancelDocumentMove(documentId);
      return;
    case "enable-2fa":
      controls.recoveryActions.openTwoFactorSettings();
      return;
    case "open-billing":
      controls.recoveryActions.openBillingSettings();
      return;
    case "inspect-outgoing":
      controls.openWriteQueueEntryRoute(
        getDocumentWriteQueueEntryKey(documentId),
      );
      return;
    case "discard-local-edits":
      controls.openDiscardLocalDocumentModal(documentId, "local-edits");
      return;
    case "discard-local-copy":
      controls.openDiscardLocalDocumentModal(documentId, "local-copy");
      return;
  }
}

function useBannerConfirmDialogState(params: {
  banner: DocumentAttentionBanner | null;
  controls?: ExplorerDocumentBannerControls | undefined;
  documentId: string;
  heldPlace?: ContainerDocumentObjectSyncState["heldPlace"];
}) {
  const { banner, controls, documentId, heldPlace } = params;
  const [cancellingDocumentId, setCancellingDocumentId] = useState<
    string | null
  >(null);
  const [confirmingPlace, setConfirmingPlace] = useState<{
    readonly documentId: string;
    readonly heldPath: string;
  } | null>(null);
  const isCancellingMove =
    Boolean(controls && banner?.actions.includes("cancel-move")) &&
    cancellingDocumentId === documentId;
  if (cancellingDocumentId !== null && !isCancellingMove) {
    setCancellingDocumentId(null);
  }
  const isConfirmingPlace =
    Boolean(
      controls &&
        heldPlace !== undefined &&
        banner?.actions.includes("confirm-held-place"),
    ) &&
    confirmingPlace?.documentId === documentId &&
    confirmingPlace.heldPath === heldPlace?.heldPath;
  if (confirmingPlace !== null && !isConfirmingPlace) {
    setConfirmingPlace(null);
  }
  return {
    isCancellingMove,
    isConfirmingPlace,
    setCancellingDocumentId,
    setConfirmingPlace,
  };
}

function isDangerBannerAction(actionId: DocumentBannerActionId): boolean {
  return (
    actionId === "discard-local-copy" || actionId === "discard-local-edits"
  );
}

export function DocumentAttentionBannerView(params: {
  banner: DocumentAttentionBanner | null;
  controls?: ExplorerDocumentBannerControls | undefined;
  documentId: string;
  documentName: string;
  heldPlace?: ContainerDocumentObjectSyncState["heldPlace"];
  nodes: ReadonlyArray<ContainerNode>;
  refusedMove: ContainerDocumentObjectSyncState["refusedMove"];
}) {
  const { banner, controls, documentId, heldPlace } = params;
  const {
    isCancellingMove,
    isConfirmingPlace,
    setCancellingDocumentId,
    setConfirmingPlace,
  } = useBannerConfirmDialogState(params);
  if (!banner) return null;

  const triggerAction = (actionId: DocumentBannerActionId) => {
    if (!controls) return;
    if (actionId === "cancel-move") {
      setCancellingDocumentId(documentId);
      return;
    }
    if (actionId === "confirm-held-place" && heldPlace) {
      setConfirmingPlace({ documentId, heldPath: heldPlace.heldPath });
      return;
    }
    runDocumentBannerAction(actionId, controls, documentId);
  };

  const renderedActions =
    controls && banner.actions.length > 0
      ? banner.actions.map((actionId) => (
          <MiniAppButton
            key={actionId}
            onClick={() => triggerAction(actionId)}
            variant={isDangerBannerAction(actionId) ? "danger" : undefined}
          >
            {getDocumentAttentionActionLabel(actionId)}
          </MiniAppButton>
        ))
      : undefined;

  return (
    <>
      <MiniAppNoticeBanner
        actions={renderedActions}
        description={banner.description}
        title={banner.title}
        tone={banner.tone}
      />
      {controls && isCancellingMove ? (
        <WriteQueueConfirmDialog
          mode="cancel-move"
          name={params.documentName}
          onCancel={() => setCancellingDocumentId(null)}
          onConfirm={() => {
            setCancellingDocumentId(null);
            runDocumentBannerAction("cancel-move", controls, documentId);
          }}
          returnPath={getMoveReturnPath(
            params.nodes,
            params.refusedMove?.returnContainerId,
          )}
        />
      ) : null}
      {controls && isConfirmingPlace && heldPlace ? (
        <WriteQueueConfirmDialog
          mode="confirm-place"
          name={params.documentName}
          onCancel={() => setConfirmingPlace(null)}
          onConfirm={() => {
            const path = heldPlace.heldPath;
            setConfirmingPlace(null);
            void controls.recoveryActions.confirmHeldPlace({
              heldPath: path,
              localId: documentId,
              objectKind: "document",
            });
          }}
          verifiedPath={formatHeldPlacePathFromNodes(heldPlace, params.nodes)}
        />
      ) : null}
    </>
  );
}
