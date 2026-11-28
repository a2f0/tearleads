import type { ContainerItemRow } from "@tearleads/client-sdk";
import type { ReactNode } from "react";
import type { AvatarUrlById } from "../../../../document-types/shared/avatar/useAvatarUrls";
import {
  getSharedItemDisplayName,
  renderSharedItemRowVisual,
  renderSharedItemVisual,
  type SharedItemVisualSize,
} from "../../../shared/explorer-items/itemVisual";

export function getExplorerContainerItemName(ctx: {
  currentSigningFingerprint: string | null | undefined;
  currentSelfContactLocalId: string | null | undefined;
  currentUserId: string | null | undefined;
  row: ContainerItemRow;
}): string {
  return getSharedItemDisplayName(ctx);
}

export function renderExplorerItemVisual(
  ctx: {
    avatarUrlByLocalId: AvatarUrlById;
    row: ContainerItemRow;
  },
  size: SharedItemVisualSize,
): ReactNode {
  return renderSharedItemVisual(ctx, size);
}

export function renderExplorerItemRowVisual(
  ctx: {
    avatarUrlByLocalId: AvatarUrlById;
    largeRows: boolean;
    row: ContainerItemRow;
  },
  size: Exclude<SharedItemVisualSize, "fill">,
): ReactNode {
  return renderSharedItemRowVisual(ctx, size);
}
