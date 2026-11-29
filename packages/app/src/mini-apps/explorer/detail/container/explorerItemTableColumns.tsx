import type { ContainerItemRow } from "@tearleads/client-sdk";
import type { MouseEvent, ReactNode } from "react";
import type { AvatarUrlById } from "../../../../document-types/shared/avatar/useAvatarUrls";
import {
  getSharedItemTableColumns,
  renderSharedItemCell,
  type SharedItemKeyboardRowProps,
} from "../../../shared/explorer-items/sharedItemTableColumns";
import { openExplorerItem } from "../item-views/explorerItemList";
import type { ExplorerItemColumnId } from "./explorerItemColumnIds";
import "./ExplorerContainerDetail.css";

export const getExplorerItemTableColumns = getSharedItemTableColumns;

export type ExplorerItemKeyboardRowProps = SharedItemKeyboardRowProps;

export interface ExplorerItemCellContext {
  avatarUrlByLocalId: AvatarUrlById;
  currentSigningFingerprint: string | null | undefined;
  currentSelfContactLocalId: string | null | undefined;
  currentUserId: string | null | undefined;
  keyboardRowProps?: ExplorerItemKeyboardRowProps | undefined;
  largeRows: boolean;
  online: boolean;
  row: ContainerItemRow;
  selectDocumentProjection: (documentId: string, containerId: string) => void;
  onItemContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: ContainerItemRow,
  ) => void;
  setSelectedId: (id: string | null) => void;
}

function canShowExplorerRowActions(row: ContainerItemRow): boolean {
  return !(row.itemKind === "document" && row.containerId === null);
}

export function renderExplorerItemCell(
  columnId: ExplorerItemColumnId,
  ctx: ExplorerItemCellContext,
): ReactNode {
  return renderSharedItemCell(columnId, {
    avatarUrlByLocalId: ctx.avatarUrlByLocalId,
    canShowRowActions: canShowExplorerRowActions,
    currentSelfContactLocalId: ctx.currentSelfContactLocalId,
    currentSigningFingerprint: ctx.currentSigningFingerprint,
    currentUserId: ctx.currentUserId,
    keyboardRowProps: ctx.keyboardRowProps,
    largeRows: ctx.largeRows,
    onItemContextMenu: ctx.onItemContextMenu,
    onOpenItem: (row) =>
      openExplorerItem({
        row,
        selectDocumentProjection: ctx.selectDocumentProjection,
        setSelectedId: ctx.setSelectedId,
      }),
    online: ctx.online,
    row: ctx.row,
  });
}
