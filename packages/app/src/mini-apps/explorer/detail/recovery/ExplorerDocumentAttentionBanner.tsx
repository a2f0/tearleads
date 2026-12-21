import type {
  ContainerDocumentObjectSyncState,
  ContainerNode,
} from "@tearleads/client-sdk";
import { useEffect, useReducer } from "react";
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
import {
  INITIAL_BANNER_CONFIRM_DIALOG_STATE,
  transitionBannerConfirmDialog,
} from "./bannerConfirmDialogMachine";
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
  const [dialog, dispatch] = useReducer(
    transitionBannerConfirmDialog,
    INITIAL_BANNER_CONFIRM_DIALOG_STATE,
  );
  const canCancelMove = banner?.actions.includes("cancel-move") ?? false;
  const canConfirmHeldPlace =
    banner?.actions.includes("confirm-held-place") ?? false;
  const hasControls = Boolean(controls);
  const heldPath = heldPlace?.heldPath ?? null;
  const effective = transitionBannerConfirmDialog(dialog, {
    canCancelMove,
    canConfirmHeldPlace,
    documentId,
    hasControls,
    heldPath,
    type: "reconcile",
  });
  useEffect(() => {
    dispatch({
      canCancelMove,
      canConfirmHeldPlace,
      documentId,
      hasControls,
      heldPath,
      type: "reconcile",
    });
  }, [canCancelMove, canConfirmHeldPlace, documentId, hasControls, heldPath]);
  return { dialog: effective, dispatch };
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
  const { dialog, dispatch } = useBannerConfirmDialogState(params);
  if (!banner) return null;

  const triggerAction = (actionId: DocumentBannerActionId) => {
    if (!controls) return;
    if (actionId === "cancel-move") {
      dispatch({ documentId, type: "open-cancel-move" });
      return;
    }
    if (actionId === "confirm-held-place" && heldPlace) {
      dispatch({
        documentId,
        heldPath: heldPlace.heldPath,
        type: "open-confirm-place",
      });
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
      {controls && dialog.status === "cancel-move" ? (
        <WriteQueueConfirmDialog
          mode="cancel-move"
          name={params.documentName}
          onCancel={() => dispatch({ type: "close" })}
          onConfirm={() => {
            dispatch({ type: "close" });
            runDocumentBannerAction("cancel-move", controls, documentId);
          }}
          returnPath={getMoveReturnPath(
            params.nodes,
            params.refusedMove?.returnContainerId,
          )}
        />
      ) : null}
      {controls && dialog.status === "confirm-place" && heldPlace ? (
        <WriteQueueConfirmDialog
          mode="confirm-place"
          name={params.documentName}
          onCancel={() => dispatch({ type: "close" })}
          onConfirm={() => {
            const path = dialog.heldPath;
            dispatch({ type: "close" });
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
