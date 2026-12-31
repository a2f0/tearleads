import { isAutomaticBlobPreviewAllowed } from "@tearleads/app-domain/document-types/shared/documentAttachmentUtils";
import type { BlobInfo, BlobStore } from "@tearleads/client-sdk";
import { Menu, MenuItem, type MenuPosition } from "@tearleads/windowing";
import { lazy, Suspense } from "react";
import { DownloadSimpleIcon } from "../../../../components/icons/themedIcons";
import {
  MiniAppImageViewer,
  MiniAppInfoSection,
  MiniAppPanel,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import {
  MiniAppInfoRow,
  MiniAppInfoTable,
  MiniAppKeyValueList,
  MiniAppKeyValueRow,
} from "../../../../components/mini-app/MiniAppTable";
import { getFilePreviewKind } from "../../../../document-types/shared/file/filePreviewKind";
import {
  MediaPreview,
  type MediaPreviewKind,
} from "../../../../document-types/shared/MediaPreview";
import { TextPreview } from "../../../../document-types/shared/TextPreview";
import type { BackgroundAudioTrack } from "../../../../host/BackgroundAudioPlayer";
import { useOptionalAppHostConfig } from "../../../../providers/host/AppHostConfigProvider";
import { formatByteLength } from "../../../../utils/formatByteLength";
import { formatMiniAppDateTime } from "../../../../utils/formatMiniAppDate";
import {
  getBlobChangedAt,
  getBlobDisplayName,
} from "../../../shared/blob-pick/blob-list/blobListState";
import {
  type BlobPreviewState,
  useBlobPreview,
} from "../../../shared/blob-pick/blob-list/blobPreview";
import {
  EXPLORER_LABELS,
  getExplorerBlobBrowserDocumentCountLabel,
  getExplorerBlobBrowserReferenceCountLabel,
} from "../../labels";
import {
  type ExplorerAttributionUserLabelResolver,
  formatExplorerAttachmentEventAction,
  formatExplorerVerifiedActor,
} from "../attributionDisplay";
import { compactId } from "../compactId";
import { BlobReferencesSection } from "./ExplorerBlobReferencesSection";
import { useBlobDetailToolbarActions } from "./useBlobDetailToolbarActions";

// pdf.js is heavy, so the viewer loads only when a PDF blob is opened.
const PdfInlineViewer = lazy(
  () => import("../../../../document-types/shared/file/PdfInlineViewer"),
);

function BlobMetadataSection(params: {
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  blob: BlobInfo;
  preview: BlobPreviewState;
}) {
  const { attributionUserLabelResolver, blob, preview } = params;
  const uploader =
    blob.uploaderUserId || blob.uploaderKeyFingerprint
      ? formatExplorerVerifiedActor(
          {
            deviceId: blob.uploaderDeviceId,
            deviceLabel: blob.uploaderDeviceLabel,
            keyFingerprint: blob.uploaderKeyFingerprint,
            userId: blob.uploaderUserId,
          },
          attributionUserLabelResolver,
        )
      : null;
  const uploaderSigned = blob.uploaderSignedAt
    ? formatMiniAppDateTime(blob.uploaderSignedAt, { emptyFallback: "" })
    : "";

  return (
    <MiniAppInfoSection heading={EXPLORER_LABELS.blobBrowserMetadataHeading}>
      {/* Pinned: a long filename wraps in the value column rather than
          squeezing the labels onto two lines. */}
      <MiniAppInfoTable className="mini-app-info-table--borderless mini-app-info-table--pinned">
        <tbody>
          <MiniAppInfoRow label={EXPLORER_LABELS.blobBrowserFilenameColumn}>
            {getBlobDisplayName(blob)}
          </MiniAppInfoRow>
          <MiniAppInfoRow
            label={EXPLORER_LABELS.blobBrowserIdRow}
            title={blob.blobId ?? undefined}
          >
            {compactId(blob.blobId)}
          </MiniAppInfoRow>
          <MiniAppInfoRow
            label={EXPLORER_LABELS.blobBrowserStorageKeyRow}
            title={blob.storageKey}
          >
            {compactId(blob.storageKey)}
          </MiniAppInfoRow>
          <MiniAppInfoRow label={EXPLORER_LABELS.blobBrowserMimeTypeRow}>
            {blob.mimeType ?? "-"}
          </MiniAppInfoRow>
          <MiniAppInfoRow label={EXPLORER_LABELS.blobBrowserByteLengthRow}>
            {formatByteLength(
              preview.status === "ready" ? preview.byteLength : blob.byteLength,
            )}
          </MiniAppInfoRow>
          <MiniAppInfoRow label={EXPLORER_LABELS.blobBrowserReferenceColumn}>
            {getExplorerBlobBrowserReferenceCountLabel(blob.referenceCount)}
            {", "}
            {getExplorerBlobBrowserDocumentCountLabel(blob.documentCount)}
          </MiniAppInfoRow>
          <MiniAppInfoRow
            label={EXPLORER_LABELS.blobBrowserUpdatedRow}
            title={getBlobChangedAt(blob) ?? undefined}
          >
            {formatMiniAppDateTime(getBlobChangedAt(blob), {
              emptyFallback: "-",
            })}
          </MiniAppInfoRow>
          {uploader?.label ? (
            <MiniAppInfoRow
              label={EXPLORER_LABELS.blobBrowserUploadedByRow}
              title={
                [uploader.title, blob.uploaderSignedAt]
                  .filter(Boolean)
                  .join(" · ") || undefined
              }
            >
              {[uploader.label, uploaderSigned].filter(Boolean).join(" · ")}
            </MiniAppInfoRow>
          ) : null}
        </tbody>
      </MiniAppInfoTable>
    </MiniAppInfoSection>
  );
}

function BlobProvenanceSection(params: {
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  blob: BlobInfo;
}) {
  const events = params.blob.attributionEvents ?? [];
  if (events.length === 0) return null;
  return (
    <MiniAppInfoSection heading={EXPLORER_LABELS.blobBrowserProvenanceHeading}>
      <MiniAppStatus>{EXPLORER_LABELS.blobBrowserProvenanceHint}</MiniAppStatus>
      <MiniAppKeyValueList>
        {events.map((ev) => {
          const action = formatExplorerAttachmentEventAction(ev, {
            bound: EXPLORER_LABELS.blobBrowserProvenanceActionBound,
            detached: EXPLORER_LABELS.blobBrowserProvenanceActionDetached,
            replaced: EXPLORER_LABELS.blobBrowserProvenanceActionReplaced,
          });
          const binder = formatExplorerVerifiedActor(
            {
              deviceId: ev.binderDeviceId,
              deviceLabel: ev.binderDeviceLabel,
              keyFingerprint: ev.binderKeyFingerprint,
              userId: ev.binderUserId,
            },
            params.attributionUserLabelResolver,
          );
          const parts = [
            compactId(ev.slotId),
            binder.label
              ? `${EXPLORER_LABELS.blobBrowserProvenanceBoundByPrefix} ${binder.label}`
              : null,
            formatMiniAppDateTime(ev.binderSignedAt, { emptyFallback: "" }),
          ].filter((part): part is string => Boolean(part));
          return (
            <MiniAppKeyValueRow
              key={ev.eventHash}
              label={`${action} · ${compactId(ev.documentId)}`}
              title={
                [binder.title, ev.binderSignedAt, ev.eventHash]
                  .filter(Boolean)
                  .join(" · ") || undefined
              }
            >
              {parts.join(" · ")}
            </MiniAppKeyValueRow>
          );
        })}
      </MiniAppKeyValueList>
    </MiniAppInfoSection>
  );
}

function BlobMediaPreview(params: {
  audioTrack?: BackgroundAudioTrack | undefined;
  blob: BlobInfo;
  kind: MediaPreviewKind;
  onOpenImage: (() => void) | null;
  url: string;
}) {
  const { audioTrack, blob, kind, onOpenImage, url } = params;
  const media = (
    <MediaPreview
      audioTrack={kind === "audio" ? audioTrack : undefined}
      className="explorer-blob-preview-media"
      kind={kind}
      label={blob.name ?? blob.blobId ?? blob.storageKey}
      url={url}
    />
  );

  // Tapping the picture is what anyone reaches for first to see it larger —
  // the toolbar's expand control is the discoverable route, not the only one.
  // The button carries its own name so the image's alt text (the blob's name,
  // which the toolbar action does not repeat) stays out of the accessible
  // name and the two controls remain distinguishable.
  return kind === "image" && onOpenImage ? (
    <button
      aria-label={EXPLORER_LABELS.blobBrowserOpenPreviewAction}
      className="explorer-blob-preview-open"
      onClick={onOpenImage}
      title={EXPLORER_LABELS.blobBrowserOpenPreviewAction}
      type="button"
    >
      {media}
    </button>
  ) : (
    media
  );
}

function BlobPdfPreview(params: {
  blob: BlobInfo;
  bytes: Uint8Array<ArrayBuffer>;
}) {
  // The window toolbar's Open already hands the PDF to a full-size viewer, so
  // the inline viewer carries no open-externally control of its own.
  return (
    <div className="explorer-blob-preview-pdf">
      <Suspense
        fallback={
          <MiniAppStatus>{EXPLORER_LABELS.blobBrowserLoading}</MiniAppStatus>
        }
      >
        <PdfInlineViewer
          bytes={params.bytes}
          fileName={getBlobDisplayName(params.blob)}
          onOpenExternal={null}
        />
      </Suspense>
    </div>
  );
}

function BlobReadyPreview(params: {
  blob: BlobInfo;
  blobStore: BlobStore;
  deferAudioRead: boolean;
  onOpenImage: (() => void) | null;
  preview: Extract<BlobPreviewState, { status: "ready" }>;
}) {
  const { blob, blobStore, deferAudioRead, onOpenImage, preview } = params;
  const { pdfBytes, text, truncated, url } = preview;
  // A type without a preview, or a blob too large to read for one.
  const noPreview = (
    <MiniAppStatus>{EXPLORER_LABELS.blobBrowserNoPreview}</MiniAppStatus>
  );
  const kind = getFilePreviewKind(blob.mimeType);

  switch (kind) {
    case "audio":
    case "image":
    case "video": {
      const canRenderDeferredAudio =
        kind === "audio" &&
        deferAudioRead &&
        isAutomaticBlobPreviewAllowed(blob);
      const displayName = getBlobDisplayName(blob);
      const audioTrack: BackgroundAudioTrack | undefined =
        kind === "audio"
          ? {
              fileName: displayName,
              mimeType: blob.mimeType,
              readBytes: () => blobStore.readBytes(blob.storageKey),
              title: displayName,
              trackId: blob.storageKey,
            }
          : undefined;
      return url === null && !canRenderDeferredAudio ? (
        noPreview
      ) : (
        <BlobMediaPreview
          audioTrack={audioTrack}
          blob={blob}
          kind={kind}
          onOpenImage={onOpenImage}
          url={url ?? ""}
        />
      );
    }
    case "pdf":
      return pdfBytes === null ? (
        noPreview
      ) : (
        <BlobPdfPreview blob={blob} bytes={pdfBytes} />
      );
    case "text":
      return text === null ? (
        noPreview
      ) : (
        <TextPreview content={{ text, truncated }} />
      );
    case null:
      return noPreview;
    default:
      return assertNever(kind);
  }
}

function BlobPreviewContent(params: {
  blob: BlobInfo;
  blobStore: BlobStore;
  deferAudioRead: boolean;
  onOpenImage: (() => void) | null;
  preview: BlobPreviewState;
}) {
  const { blob, blobStore, deferAudioRead, onOpenImage, preview } = params;

  if (preview.status === "loading") {
    return <MiniAppStatus>{EXPLORER_LABELS.blobBrowserLoading}</MiniAppStatus>;
  }

  if (preview.status === "missing") {
    return (
      <MiniAppStatus>
        {EXPLORER_LABELS.blobBrowserLocalBytesMissing}
      </MiniAppStatus>
    );
  }

  if (preview.status === "error") {
    return <MiniAppStatus tone="error">{preview.error}</MiniAppStatus>;
  }

  if (preview.status !== "ready") {
    return (
      <MiniAppStatus>{EXPLORER_LABELS.blobBrowserNoPreview}</MiniAppStatus>
    );
  }

  return (
    <BlobReadyPreview
      blob={blob}
      blobStore={blobStore}
      deferAudioRead={deferAudioRead}
      onOpenImage={onOpenImage}
      preview={preview}
    />
  );
}

function assertNever(value: never): never {
  throw new Error(`Unhandled file preview kind: ${JSON.stringify(value)}`);
}

function BlobPreviewSection(params: {
  blob: BlobInfo;
  blobStore: BlobStore;
  deferAudioRead: boolean;
  onOpenImage: (() => void) | null;
  preview: BlobPreviewState;
}) {
  return (
    <MiniAppInfoSection heading={EXPLORER_LABELS.blobBrowserPreviewHeading}>
      <div className="explorer-blob-preview-frame">
        <BlobPreviewContent
          blob={params.blob}
          blobStore={params.blobStore}
          deferAudioRead={params.deferAudioRead}
          onOpenImage={params.onOpenImage}
          preview={params.preview}
        />
      </div>
    </MiniAppInfoSection>
  );
}

export function BlobDetail(params: {
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  blob: BlobInfo | null;
  blobStore: BlobStore;
  containerNamesById: ReadonlyMap<string, string>;
  downloadMessage: string | null;
  onDownload: (blob: BlobInfo) => void;
  openDocumentInfoRoute: (localId: string, containerId: string) => void;
  previewRefreshTrigger?: unknown;
  selectDocumentProjection: (documentId: string, containerId: string) => void;
}) {
  const deferAudioRead =
    useOptionalAppHostConfig()?.backgroundAudioPlayer !== undefined;
  const preview = useBlobPreview({
    blob: params.blob,
    blobStore: params.blobStore,
    deferAudioRead,
    refreshTrigger: params.previewRefreshTrigger,
  });
  // Open and Download live on the window toolbar / routed app bar rather than in
  // a bar of their own inside the panel, so the detail screen is all content.
  const toolbar = useBlobDetailToolbarActions({
    blob: params.blob,
    onDownload: params.onDownload,
    preview,
  });

  if (!params.blob) {
    return (
      <MiniAppPanel className="explorer-blob-browser-detail">
        <MiniAppStatus>{EXPLORER_LABELS.blobBrowserNoSelection}</MiniAppStatus>
      </MiniAppPanel>
    );
  }

  const blob = params.blob;

  return (
    <>
      {params.downloadMessage ? (
        <MiniAppStatus tone="error">{params.downloadMessage}</MiniAppStatus>
      ) : null}
      <MiniAppPanel className="explorer-blob-browser-detail">
        <BlobPreviewSection
          blob={blob}
          blobStore={params.blobStore}
          deferAudioRead={deferAudioRead}
          onOpenImage={toolbar.openImage}
          preview={preview}
        />
        <BlobMetadataSection
          attributionUserLabelResolver={params.attributionUserLabelResolver}
          blob={blob}
          preview={preview}
        />
        <BlobReferencesSection
          blob={blob}
          containerNamesById={params.containerNamesById}
          openDocumentInfoRoute={params.openDocumentInfoRoute}
          selectDocumentProjection={params.selectDocumentProjection}
        />
        <BlobProvenanceSection
          attributionUserLabelResolver={params.attributionUserLabelResolver}
          blob={blob}
        />
      </MiniAppPanel>
      {toolbar.viewerUrl ? (
        <MiniAppImageViewer
          label={getBlobDisplayName(blob)}
          onClose={toolbar.closeViewer}
          onDownload={toolbar.handleDownload}
          url={toolbar.viewerUrl}
        />
      ) : null}
    </>
  );
}

export function BlobBrowserRowContextMenu(params: {
  blob: BlobInfo;
  onClose: () => void;
  onDownload: (blob: BlobInfo) => void;
  position: MenuPosition;
}) {
  const { blob, onClose, onDownload, position } = params;

  return (
    <Menu direction="down" onClose={onClose} position={position}>
      <MenuItem
        icon={DownloadSimpleIcon}
        label={EXPLORER_LABELS.blobBrowserDownloadAction}
        onClick={() => {
          onClose();
          onDownload(blob);
        }}
      />
    </Menu>
  );
}
