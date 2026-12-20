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

export function DocumentAttentionBannerView(params: {
  banner: DocumentAttentionBanner | null;
  controls?: ExplorerDocumentBannerControls | undefined;
  documentId: string;
  documentName: string;
  nodes: ReadonlyArray<ContainerNode>;
  refusedMove: ContainerDocumentObjectSyncState["refusedMove"];
}) {
  const { banner, controls, documentId } = params;
  const [cancellingDocumentId, setCancellingDocumentId] = useState<
    string | null
  >(null);
  // The move can end while the question is open.
  const canCancelMove = Boolean(
    controls && banner?.actions.includes("cancel-move"),
  );
  const isCancellingMove = canCancelMove && cancellingDocumentId === documentId;
  if (cancellingDocumentId !== null && !isCancellingMove) {
    setCancellingDocumentId(null);
  }
  if (!banner) return null;

  const renderedActions =
    controls && banner.actions.length > 0
      ? banner.actions.map((actionId) => (
          <MiniAppButton
            key={actionId}
            onClick={() =>
              actionId === "cancel-move"
                ? setCancellingDocumentId(documentId)
                : runDocumentBannerAction(actionId, controls, documentId)
            }
            variant={
              actionId === "discard-local-copy" ||
              actionId === "discard-local-edits"
                ? "danger"
                : undefined
            }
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
    </>
  );
}
