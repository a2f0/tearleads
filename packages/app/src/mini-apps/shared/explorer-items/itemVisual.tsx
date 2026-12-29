import type { StoredDocumentKind } from "@tearleads/client-sdk";
import { type ReactNode, useState } from "react";
import type { IconGlyph } from "../../../components/icons/iconGlyph";
import { MiniAppItemThumb } from "../../../components/mini-app/item-view/MiniAppItemThumb";
import { classNames } from "../../../components/shared/classNames";
import { DocumentAvatarImage } from "../../../document-types/shared/avatar/DocumentAvatarImage";
import type { AvatarUrlById } from "../../../document-types/shared/avatar/useAvatarUrls";
import { getViewerRelativeContactDocumentLabel } from "../../../stores/contacts/contactLabels";
import { getContainerIcon } from "../containers/containerIcons";
import { getDocumentAvatar, getDocumentThumbnailUrl } from "./documentAvatar";
import { resolveDocumentIcon } from "./documentIcons";

export type SharedVisualItem =
  | {
      readonly icon?: string | null | undefined;
      readonly itemKind: "container";
      readonly name: string;
    }
  | {
      readonly documentKind: StoredDocumentKind;
      readonly icon?: string | null | undefined;
      readonly itemKind: "document";
      readonly localId: string;
      readonly name: string;
    };

export type SharedItemVisualSize = "fill" | "inline" | "summary";

const ITEM_GLYPH_SIZES: Readonly<
  Record<SharedItemVisualSize, number | string>
> = {
  fill: "100%",
  inline: 16,
  summary: 32,
};

const ITEM_ICON_SIZE_CLASSES: Readonly<
  Record<SharedItemVisualSize, string | undefined>
> = {
  fill: undefined,
  inline: "mini-app-item-icon--inline",
  summary: "mini-app-item-icon--summary",
};

const ITEM_AVATAR_SIZE_CLASSES: Readonly<
  Record<SharedItemVisualSize, string | undefined>
> = {
  fill: undefined,
  inline: "mini-app-item-avatar--inline",
  summary: "mini-app-item-avatar--summary",
};

const ITEM_THUMB_IMAGE_SIZE_CLASSES: Readonly<
  Record<SharedItemVisualSize, string | undefined>
> = {
  fill: undefined,
  inline: "mini-app-item-thumb-image--inline",
  summary: "mini-app-item-thumb-image--summary",
};

export function getSharedItemDisplayName(ctx: {
  currentSelfContactLocalId: string | null | undefined;
  currentSigningFingerprint: string | null | undefined;
  currentUserId: string | null | undefined;
  row: SharedVisualItem;
}): string {
  const { row } = ctx;
  if (row.itemKind !== "document") {
    return row.name;
  }

  return getViewerRelativeContactDocumentLabel({
    currentSelfContactLocalId: ctx.currentSelfContactLocalId,
    currentSigningFingerprint: ctx.currentSigningFingerprint,
    currentUserId: ctx.currentUserId,
    documentKind: row.documentKind,
    fallbackLabel: row.name,
    localId: row.localId,
  });
}

function resolveSharedItemIcon(row: SharedVisualItem): {
  containerIcon: string | null;
  hasCustomIcon: boolean;
  Icon: IconGlyph;
  name: string;
} {
  if (row.itemKind === "container") {
    const containerIcon = getContainerIcon({
      icon: row.icon,
      isOpen: false,
    });
    return {
      containerIcon: containerIcon.containerIcon,
      hasCustomIcon: false,
      Icon: containerIcon.Component,
      name: containerIcon.name,
    };
  }

  const documentIcon = resolveDocumentIcon({
    documentKind: row.documentKind,
    icon: row.icon,
  });
  return {
    containerIcon: null,
    hasCustomIcon: documentIcon.customIcon !== null,
    Icon: documentIcon.Component,
    name: documentIcon.name,
  };
}

/**
 * Renders a rectangular document thumbnail image and falls back to `fallback`
 * if the browser cannot decode the image (such as a small HEIC, TIFF, or
 * corrupt file whose thumbnail draw was refused). Tracks the failed URL so a
 * later replacement URL (for example a newly drawn thumbnail) renders cleanly.
 */
export function ItemThumbnailImage(props: {
  readonly className?: string | undefined;
  readonly fallback: ReactNode;
  readonly src: string;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  if (failedSrc === props.src) {
    return props.fallback;
  }

  return (
    <img
      alt=""
      aria-hidden="true"
      className={props.className}
      draggable={false}
      onError={() => setFailedSrc(props.src)}
      src={props.src}
    />
  );
}

function resolveDocumentThumbnail(
  row: SharedVisualItem,
  hasCustomIcon: boolean,
  avatarUrlByLocalId: AvatarUrlById,
): { readonly isPdf: boolean; readonly url: string } | null {
  if (row.itemKind !== "document" || hasCustomIcon) {
    return null;
  }
  const url = getDocumentThumbnailUrl(row, avatarUrlByLocalId);
  return url ? { isPdf: row.documentKind === "pdf", url } : null;
}

export function renderSharedItemVisual(
  ctx: {
    avatarUrlByLocalId: AvatarUrlById;
    row: SharedVisualItem;
  },
  size: SharedItemVisualSize,
): ReactNode {
  const { row } = ctx;
  const itemIcon = resolveSharedItemIcon(row);
  const ItemIcon = itemIcon.Icon;
  const avatar =
    row.itemKind === "document"
      ? getDocumentAvatar(row, ctx.avatarUrlByLocalId)
      : null;

  if (avatar?.imageUrl || (avatar && !itemIcon.hasCustomIcon)) {
    return (
      <DocumentAvatarImage
        className={ITEM_AVATAR_SIZE_CLASSES[size]}
        fallbackIcon={avatar.fallbackIcon}
        imageUrl={avatar.imageUrl}
        size={size === "inline" ? "small" : "medium"}
      />
    );
  }

  const fallbackIcon = (
    <ItemIcon
      aria-hidden="true"
      className={classNames(
        "mini-app-item-icon",
        ITEM_ICON_SIZE_CLASSES[size],
        "explorer-item-icon",
      )}
      data-container-icon={itemIcon.containerIcon ?? undefined}
      data-icon={itemIcon.name}
      focusable="false"
      size={ITEM_GLYPH_SIZES[size]}
      weight={size === "fill" ? "light" : "regular"}
    />
  );

  const thumbnail = resolveDocumentThumbnail(
    row,
    itemIcon.hasCustomIcon,
    ctx.avatarUrlByLocalId,
  );

  if (thumbnail) {
    return (
      <ItemThumbnailImage
        className={classNames(
          "mini-app-item-thumb-image",
          ITEM_THUMB_IMAGE_SIZE_CLASSES[size],
          thumbnail.isPdf && "mini-app-item-thumb-image--pdf",
        )}
        fallback={fallbackIcon}
        src={thumbnail.url}
      />
    );
  }

  return fallbackIcon;
}

export function renderSharedItemRowVisual(
  ctx: {
    avatarUrlByLocalId: AvatarUrlById;
    largeRows: boolean;
    row: SharedVisualItem;
  },
  size: Exclude<SharedItemVisualSize, "fill">,
): ReactNode {
  return ctx.largeRows ? (
    <MiniAppItemThumb>{renderSharedItemVisual(ctx, "fill")}</MiniAppItemThumb>
  ) : (
    renderSharedItemVisual(ctx, size)
  );
}
