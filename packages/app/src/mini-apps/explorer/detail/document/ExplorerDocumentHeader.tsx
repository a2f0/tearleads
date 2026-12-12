import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import {
  type ContainerDocumentObjectSyncState,
  getStoredDocumentTypeLabel,
} from "@tearleads/client-sdk";
import type { MouseEvent, Ref } from "react";
import {
  MiniAppActions,
  MiniAppHeader,
  MiniAppHeaderCopy,
} from "../../../../components/mini-app/MiniAppLayout";
import { MiniAppRowActionsButton } from "../../../../components/mini-app/MiniAppTable";
import { isAttentionSyncStatus } from "../../../shared/explorer-items/ObjectSyncStateBadge";
import type { ExplorerMenuDocument } from "../../context-menu/ExplorerContextMenu";
import { EXPLORER_LABELS, getExplorerDocumentSubtitle } from "../../labels";
import { ExplorerSyncStateBadge } from "../../shared/ExplorerSyncStateBadge";

export type ExplorerDocumentMenuOpener = (
  event: MouseEvent<HTMLElement>,
  document: ExplorerMenuDocument,
) => void;

/**
 * The open document's header, laid out like a folder's: its title and type,
 * then its sync badge, the slot its Find box draws into, and the menu its row
 * offers in a listing.
 */
export function ExplorerDocumentHeader(params: {
  containerName: string | null;
  document: ExplorerMenuDocument;
  documentKind: string;
  findSlotRef: Ref<HTMLDivElement>;
  online: boolean;
  onOpenMenu: ExplorerDocumentMenuOpener;
  showHeaderSyncIndicator: boolean;
  syncState: ContainerDocumentObjectSyncState;
  title: string;
}) {
  const showSyncBadge =
    params.showHeaderSyncIndicator ||
    isAttentionSyncStatus(params.syncState.status);
  const actionsLabel = `${EXPLORER_LABELS.documentHeaderActionsLabel}: ${params.title}`;
  return (
    <MiniAppHeader className="explorer-document-header">
      <MiniAppHeaderCopy>
        <strong>{params.title}</strong>
        <span>
          {getExplorerDocumentSubtitle({
            containerName: params.containerName,
            documentTypeLabel: getStoredDocumentTypeLabel(
              params.documentKind,
              APP_DOCUMENT_PROJECTOR_DEFINITIONS,
            ),
          })}
        </span>
      </MiniAppHeaderCopy>
      <MiniAppActions className="explorer-detail-header-actions">
        {showSyncBadge ? (
          <ExplorerSyncStateBadge
            online={params.online}
            syncState={params.syncState}
          />
        ) : null}
        <div className="explorer-document-find-slot" ref={params.findSlotRef} />
        <MiniAppRowActionsButton
          aria-label={actionsLabel}
          onClick={(event) => params.onOpenMenu(event, params.document)}
          title={actionsLabel}
        />
      </MiniAppActions>
    </MiniAppHeader>
  );
}
