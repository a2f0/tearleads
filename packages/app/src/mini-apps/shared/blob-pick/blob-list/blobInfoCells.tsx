import {
  type BlobInfo,
  type BlobStore,
  type ContainerDocumentObjectSyncState,
  createContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import type { ReactNode } from "react";
import { MiniAppItemThumb } from "../../../../components/mini-app/item-view/MiniAppItemThumb";
import type { KeyboardRovingItemProps } from "../../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppCompactTableCell,
  type MiniAppCompactTableField,
  MiniAppTableActionButton,
  MiniAppTableCell,
  MiniAppTableText,
} from "../../../../components/mini-app/MiniAppTable";
import { classNames } from "../../../../components/shared/classNames";
import { getAttachmentFileType } from "../../../../document-types/shared/attachmentFileType";
import { formatByteLength } from "../../../../utils/formatByteLength";
import { formatMiniAppDateTime } from "../../../../utils/formatMiniAppDate";
import type {
  BlobInfoColumnId,
  BlobInfoCompactFieldColumnId,
} from "./blobListColumns";
import { getBlobInfoColumnLabel } from "./blobListColumns";
import {
  BLOB_LIST_LABELS,
  getBlobListReferenceCountLabel,
} from "./blobListLabels";
import { getBlobChangedAt, getBlobDisplayName } from "./blobListState";
import { useBlobThumbnailUrl } from "./blobPreview";

// A host that shows the sync column supplies the cell: the shared table computes
// the generic per-blob sync state and hands it back for host-specific rendering
// (e.g. the Explorer's sync badge). Omitting it drops the sync column entirely.
export type RenderBlobSyncCell = (
  syncState: ContainerDocumentObjectSyncState,
  online: boolean,
) => ReactNode;

function getBlobInfoSyncState(
  blob: BlobInfo,
): ContainerDocumentObjectSyncState {
  const pendingReferences = blob.references.filter(
    (reference) => reference.attachmentKind === "pending",
  );

  return createContainerDocumentObjectSyncState({
    localOnly: !blob.blobId && pendingReferences.length === 0,
    pendingAttachmentBytes: pendingReferences.reduce(
      (total, reference) => total + reference.byteLength,
      0,
    ),
    pendingAttachmentCount: pendingReferences.length,
  });
}

function getBlobIdentity(blob: BlobInfo): string {
  return blob.blobId ?? blob.storageKey;
}

// Browsers don't reliably show a `title` on a disabled button, so the
// not-selectable hint rides on the never-disabled element wrapping it, which
// resolves the tooltip for the button inside.
export function getBlobIdentityTitle(
  blob: BlobInfo,
  selectable: boolean,
): string {
  return selectable
    ? getBlobIdentity(blob)
    : BLOB_LIST_LABELS.pickUnavailableHint;
}

export function blobThumbnailImageClassName(mimeType: string | null): string {
  const isPdf =
    mimeType?.split(";", 1)[0]?.trim().toLowerCase() === "application/pdf";
  return isPdf
    ? "explorer-blob-browser-thumb-image explorer-blob-browser-thumb-image--pdf"
    : "explorer-blob-browser-thumb-image";
}

// A blob's visual: its thumbnail (an image, or a PDF's first page) when it has
// one, otherwise a file-type icon. Both fill their surrounding
// `.mini-app-item-thumb` square so CSS tokens stay the one place every view's
// visual size is decided.
export function BlobThumbnail(params: {
  blob: BlobInfo;
  blobStore: BlobStore;
  weight?: "light" | "regular" | undefined;
}) {
  const { blob, blobStore, weight = "regular" } = params;
  const thumbnailUrl = useBlobThumbnailUrl({ blob, blobStore });
  const { Icon } = getAttachmentFileType({
    mimeType: blob.mimeType,
    name: blob.name,
  });

  return thumbnailUrl ? (
    <img
      alt=""
      className={blobThumbnailImageClassName(blob.mimeType)}
      src={thumbnailUrl}
    />
  ) : (
    <Icon
      aria-hidden
      className="mini-app-item-icon explorer-blob-browser-thumb-icon"
      size="100%"
      weight={weight}
    />
  );
}

// The identity control hides the blob id and shows a thumbnail instead. The id
// stays reachable via the button's accessible name and the tooltip. A folded row
// promotes it to the summary's spanning visual, hence the larger compact size.
function BlobIdentityButton(params: {
  blob: BlobInfo;
  blobStore: BlobStore;
  compact: boolean;
  keyboardProps?: KeyboardRovingItemProps | undefined;
  largeRows: boolean;
  onSelectBlob: (blob: BlobInfo) => void;
  selectable: boolean;
}) {
  const {
    blob,
    blobStore,
    compact,
    keyboardProps,
    largeRows,
    onSelectBlob,
    selectable,
  } = params;

  return (
    <MiniAppTableActionButton
      {...keyboardProps}
      aria-label={getBlobIdentity(blob)}
      className={classNames(
        "mini-app-item-row-button",
        "explorer-blob-browser-row-button",
        compact && "explorer-blob-browser-row-button--compact",
      )}
      disabled={!selectable}
      onClick={() => onSelectBlob(blob)}
    >
      {/* The shared square: the list's large-rows view sizes it
          (MiniAppItemView.css). */}
      <MiniAppItemThumb
        className={classNames(
          "explorer-blob-browser-thumb",
          compact && "explorer-blob-browser-thumb--compact",
        )}
      >
        {/* Both thumbnails and fallback glyphs fill the shared square; large
            rows step down to the lighter stroke. */}
        <BlobThumbnail
          blob={blob}
          blobStore={blobStore}
          weight={largeRows ? "light" : "regular"}
        />
      </MiniAppItemThumb>
    </MiniAppTableActionButton>
  );
}

function BlobIdentityCell(params: {
  blob: BlobInfo;
  blobStore: BlobStore;
  keyboardProps?: KeyboardRovingItemProps | undefined;
  largeRows: boolean;
  onSelectBlob: (blob: BlobInfo) => void;
  selectable: boolean;
}) {
  return (
    <MiniAppTableCell
      title={getBlobIdentityTitle(params.blob, params.selectable)}
    >
      <BlobIdentityButton
        blob={params.blob}
        blobStore={params.blobStore}
        compact={false}
        keyboardProps={params.keyboardProps}
        largeRows={params.largeRows}
        onSelectBlob={params.onSelectBlob}
        selectable={params.selectable}
      />
    </MiniAppTableCell>
  );
}

function getBlobOrganizationLabel(
  blob: BlobInfo,
  organizationNamesById: ReadonlyMap<string, string>,
): string {
  const organizationId = blob.organizationId;
  if (!organizationId) {
    return "-";
  }

  return organizationNamesById.get(organizationId) ?? organizationId;
}

export function renderBlobInfoCell(params: {
  blob: BlobInfo;
  blobStore: BlobStore;
  columnId: BlobInfoColumnId;
  keyboardProps?: KeyboardRovingItemProps | undefined;
  largeRows: boolean;
  online: boolean;
  onSelectBlob: (blob: BlobInfo) => void;
  organizationNamesById: ReadonlyMap<string, string>;
  renderSyncCell: RenderBlobSyncCell | undefined;
  selectable: boolean;
}) {
  const {
    blob,
    blobStore,
    columnId,
    keyboardProps,
    largeRows,
    online,
    onSelectBlob,
    organizationNamesById,
    renderSyncCell,
    selectable,
  } = params;

  switch (columnId) {
    case "blob":
      return (
        <BlobIdentityCell
          blob={blob}
          blobStore={blobStore}
          key="blob"
          keyboardProps={keyboardProps}
          largeRows={largeRows}
          onSelectBlob={onSelectBlob}
          selectable={selectable}
        />
      );
    case "filename": {
      const name = getBlobDisplayName(blob);
      return (
        <MiniAppTableCell key="filename" title={name}>
          <MiniAppTableText>{name}</MiniAppTableText>
        </MiniAppTableCell>
      );
    }
    case "organization":
      return (
        <MiniAppTableCell
          key="organization"
          title={blob.organizationId ?? undefined}
        >
          {getBlobOrganizationLabel(blob, organizationNamesById)}
        </MiniAppTableCell>
      );
    case "mime":
      return (
        <MiniAppTableCell key="mime" title={blob.mimeType ?? undefined}>
          <MiniAppTableText>{blob.mimeType ?? "-"}</MiniAppTableText>
        </MiniAppTableCell>
      );
    case "size":
      return (
        <MiniAppTableCell key="size">
          {formatByteLength(blob.byteLength)}
        </MiniAppTableCell>
      );
    case "references":
      return (
        <MiniAppTableCell key="references">
          {getBlobListReferenceCountLabel(blob.referenceCount)}
        </MiniAppTableCell>
      );
    case "updated":
      return (
        <MiniAppTableCell
          key="updated"
          title={getBlobChangedAt(blob) ?? undefined}
        >
          {formatMiniAppDateTime(getBlobChangedAt(blob), {
            emptyFallback: "-",
          })}
        </MiniAppTableCell>
      );
    case "sync":
      return renderSyncCell ? (
        <MiniAppTableCell
          key="sync"
          className="explorer-blob-browser-sync-cell"
        >
          {renderSyncCell(getBlobInfoSyncState(blob), online)}
        </MiniAppTableCell>
      ) : null;
  }
}

// One folded line-field per visible data column, in the same order the wide
// table shows them: the first lands on the primary line, the rest share the
// muted second line.
function getBlobInfoCompactField(
  columnId: BlobInfoCompactFieldColumnId,
  params: {
    blob: BlobInfo;
    online: boolean;
    organizationNamesById: ReadonlyMap<string, string>;
    renderSyncCell: RenderBlobSyncCell | undefined;
  },
): MiniAppCompactTableField {
  const { blob, online, organizationNamesById, renderSyncCell } = params;
  const label = getBlobInfoColumnLabel(columnId);

  switch (columnId) {
    case "filename": {
      const name = getBlobDisplayName(blob);
      return { id: columnId, label, text: name, title: name };
    }
    case "organization":
      return {
        id: columnId,
        label,
        text: getBlobOrganizationLabel(blob, organizationNamesById),
        title: blob.organizationId ?? undefined,
      };
    case "mime":
      return { id: columnId, label, text: blob.mimeType ?? "-" };
    case "size":
      return { id: columnId, label, text: formatByteLength(blob.byteLength) };
    case "references":
      return {
        id: columnId,
        label,
        text: getBlobListReferenceCountLabel(blob.referenceCount),
      };
    case "updated":
      return {
        id: columnId,
        label,
        text: formatMiniAppDateTime(getBlobChangedAt(blob), {
          emptyFallback: "-",
        }),
        title: getBlobChangedAt(blob) ?? undefined,
      };
    case "sync":
      // The badge carries its own accessible name, so it is `content` (which
      // never takes the visually-hidden label prefix) rather than text.
      return {
        content: renderSyncCell?.(getBlobInfoSyncState(blob), online),
        id: columnId,
      };
  }
}

// The folded row: the thumbnail spans both lines, the first visible data column
// leads, and the rest share the muted second line.
export function BlobSummaryCell(params: {
  blob: BlobInfo;
  blobStore: BlobStore;
  columnIds: ReadonlyArray<BlobInfoCompactFieldColumnId>;
  keyboardProps?: KeyboardRovingItemProps | undefined;
  largeRows: boolean;
  online: boolean;
  onSelectBlob: (blob: BlobInfo) => void;
  organizationNamesById: ReadonlyMap<string, string>;
  renderSyncCell: RenderBlobSyncCell | undefined;
  selectable: boolean;
}) {
  const fields = params.columnIds.map((columnId) =>
    getBlobInfoCompactField(columnId, {
      blob: params.blob,
      online: params.online,
      organizationNamesById: params.organizationNamesById,
      renderSyncCell: params.renderSyncCell,
    }),
  );

  return (
    <MiniAppCompactTableCell
      primary={fields.slice(0, 1)}
      secondary={fields.slice(1)}
      visual={
        <span title={getBlobIdentityTitle(params.blob, params.selectable)}>
          <BlobIdentityButton
            blob={params.blob}
            blobStore={params.blobStore}
            compact
            keyboardProps={params.keyboardProps}
            largeRows={params.largeRows}
            onSelectBlob={params.onSelectBlob}
            selectable={params.selectable}
          />
        </span>
      }
    />
  );
}
