import type {
  DocumentAttachment,
  DocumentAttachmentStatus,
} from "@tearleads/client-sdk";
import { type DragEvent, useId } from "react";
import {
  ArrowsClockwiseIcon,
  DownloadSimpleIcon,
  FileArrowUpIcon,
  StackIcon,
  TrashIcon,
} from "../../components/icons/themedIcons";
import { MiniAppButton } from "../../components/mini-app/MiniAppLayout";
import { classNames } from "../../components/shared/classNames";
import { formatByteLength } from "../../utils/formatByteLength";
import { AttachmentActionButton } from "../shared/AttachmentActionButton";
import {
  AttachmentPreviewNotice,
  type AttachmentPreviewNoticeSource,
} from "../shared/AttachmentPreviewNotice";
import { getAttachmentFileType } from "../shared/attachmentFileType";
import { CompactDrawerToggle } from "../shared/CompactDrawerToggle";
import { useAttachmentTileUrl } from "../shared/useAttachmentTileUrl";
import "./NoteAttachmentsCompact.css";
import "./NoteDocument.css";
import { NOTE_DOCUMENT_LABELS } from "./noteDocumentLabels";

export type NoteDropzoneElement = HTMLFieldSetElement | HTMLLabelElement;
export type NoteAttachmentImageUrlBySlotId = Readonly<Record<string, string>>;
export type NoteAttachmentStatusBySlotId = Readonly<
  Record<string, DocumentAttachmentStatus>
>;

// A lost copy reads as syncing while the document's sync fetches it again.
function attachmentBadgeLabel(
  status: DocumentAttachmentStatus | undefined,
  syncing = false,
): string | null {
  if (status === "syncing" || (syncing && status === "unavailable"))
    return NOTE_DOCUMENT_LABELS.attachmentSyncing;
  if (status === "intent-mismatch")
    return NOTE_DOCUMENT_LABELS.attachmentDiffers;
  if (status === "unavailable")
    return NOTE_DOCUMENT_LABELS.attachmentUnavailable;
  return null;
}

// Highest-priority status across attachments so a collapsed compact drawer
// still signals missing, differing, or syncing copies at a glance.
function compactSummaryBadgeLabel(
  attachments: ReadonlyArray<DocumentAttachment>,
  attachmentStatusBySlotId: NoteAttachmentStatusBySlotId,
): string | null {
  let hasDiffers = false;
  let hasSyncing = false;
  for (const attachment of attachments) {
    const status = attachmentStatusBySlotId[attachment.slotId];
    if (status === "unavailable") {
      return NOTE_DOCUMENT_LABELS.attachmentUnavailable;
    }
    if (status === "intent-mismatch") hasDiffers = true;
    if (status === "syncing") hasSyncing = true;
  }
  if (hasDiffers) return NOTE_DOCUMENT_LABELS.attachmentDiffers;
  if (hasSyncing) return NOTE_DOCUMENT_LABELS.attachmentSyncing;
  return null;
}

function CompactAttachmentIconActions({
  onSelectBlob,
  onUploadAttachment,
}: {
  onSelectBlob: (() => void) | undefined;
  onUploadAttachment: () => void;
}) {
  return (
    <div className="note-document-attachments-actions">
      <MiniAppButton
        aria-label={NOTE_DOCUMENT_LABELS.uploadAttachment}
        className="icon-button attachment-action-button"
        onClick={onUploadAttachment}
        title={NOTE_DOCUMENT_LABELS.uploadAttachment}
      >
        <FileArrowUpIcon aria-hidden size={18} />
      </MiniAppButton>
      {onSelectBlob ? (
        <MiniAppButton
          aria-label={NOTE_DOCUMENT_LABELS.selectBlob}
          className="icon-button attachment-action-button"
          onClick={onSelectBlob}
          title={NOTE_DOCUMENT_LABELS.selectBlob}
        >
          <StackIcon aria-hidden size={18} />
        </MiniAppButton>
      ) : null}
    </div>
  );
}

function StandardAttachmentActions({
  fullRow = false,
  onSelectBlob,
  onUploadAttachment,
}: {
  fullRow?: boolean | undefined;
  onSelectBlob: (() => void) | undefined;
  onUploadAttachment: () => void;
}) {
  return (
    <div
      className={classNames(
        "note-document-attachments-actions",
        fullRow && "note-document-attachments-actions--full",
      )}
    >
      <AttachmentActionButton
        label={NOTE_DOCUMENT_LABELS.uploadAttachment}
        onClick={onUploadAttachment}
      >
        <FileArrowUpIcon aria-hidden size={14} />
      </AttachmentActionButton>
      {onSelectBlob ? (
        <AttachmentActionButton
          label={NOTE_DOCUMENT_LABELS.selectBlob}
          onClick={onSelectBlob}
        >
          <StackIcon aria-hidden size={14} />
        </AttachmentActionButton>
      ) : null}
    </div>
  );
}

function CompactAttachmentsHeader({
  attachments,
  attachmentStatusBySlotId,
  expanded,
  interactive,
  listId,
  onSelectBlob,
  onToggleExpanded,
  onUploadAttachment,
}: {
  attachments: ReadonlyArray<DocumentAttachment>;
  attachmentStatusBySlotId: NoteAttachmentStatusBySlotId;
  expanded: boolean;
  interactive: boolean;
  listId: string;
  onSelectBlob: (() => void) | undefined;
  onToggleExpanded: (() => void) | undefined;
  onUploadAttachment: () => void;
}) {
  const summaryBadge = !expanded
    ? compactSummaryBadgeLabel(attachments, attachmentStatusBySlotId)
    : null;
  return (
    <div className="note-document-attachments-header">
      <CompactDrawerToggle
        className="note-document-attachments-toggle"
        controlsId={listId}
        expanded={expanded}
        onToggle={onToggleExpanded}
      >
        <span className="note-document-attachments-title">
          {NOTE_DOCUMENT_LABELS.attachmentsCount(attachments.length)}
        </span>
        {summaryBadge ? (
          <span className="note-document-attachments-summary-badge">
            {summaryBadge}
          </span>
        ) : null}
      </CompactDrawerToggle>
      {interactive ? (
        <CompactAttachmentIconActions
          onSelectBlob={onSelectBlob}
          onUploadAttachment={onUploadAttachment}
        />
      ) : null}
    </div>
  );
}

function NoteAttachmentsHeader(props: {
  attachments: ReadonlyArray<DocumentAttachment>;
  attachmentStatusBySlotId: NoteAttachmentStatusBySlotId;
  compact: boolean;
  expanded: boolean;
  hasAttachments: boolean;
  interactive: boolean;
  listId: string;
  onSelectBlob: (() => void) | undefined;
  onToggleExpanded: (() => void) | undefined;
  onUploadAttachment: () => void;
}) {
  if (props.compact && props.hasAttachments) {
    return <CompactAttachmentsHeader {...props} />;
  }

  // On a phone with zero attachments and both attach actions, give the single
  // footer row directly to Upload + Attach Existing so neither wraps or hides
  // behind an opaque icon.
  if (props.compact && props.interactive && props.onSelectBlob) {
    return (
      <div className="note-document-attachments-header">
        <StandardAttachmentActions
          fullRow
          onSelectBlob={props.onSelectBlob}
          onUploadAttachment={props.onUploadAttachment}
        />
      </div>
    );
  }

  return (
    <div className="note-document-attachments-header">
      <span className="note-document-attachments-title">
        {props.hasAttachments
          ? NOTE_DOCUMENT_LABELS.attachmentsCount(props.attachments.length)
          : NOTE_DOCUMENT_LABELS.attachments}
      </span>
      {props.interactive ? (
        <StandardAttachmentActions
          onSelectBlob={props.onSelectBlob}
          onUploadAttachment={props.onUploadAttachment}
        />
      ) : null}
    </div>
  );
}

// Saves the file, or fetches it again when this device has no good copy.
function NoteAttachmentDownloadButton({
  name,
  onDownload,
  syncing,
  unavailable,
}: {
  name: string;
  onDownload: () => void;
  syncing: boolean;
  unavailable: boolean;
}) {
  const fetching = unavailable && syncing;
  const label = unavailable
    ? NOTE_DOCUMENT_LABELS.retryAttachmentDownload(name)
    : NOTE_DOCUMENT_LABELS.downloadAttachment(name);
  const DownloadIcon = unavailable ? ArrowsClockwiseIcon : DownloadSimpleIcon;
  return (
    <button
      type="button"
      className="icon-button note-document-attachment-tool"
      aria-busy={fetching || undefined}
      aria-label={label}
      disabled={fetching}
      title={label}
      onClick={onDownload}
    >
      <DownloadIcon aria-hidden size={18} />
    </button>
  );
}

// A single attachment tile (or compact row on mobile): a fixed thumbnail (an
// image, or a PDF's first page, else a type icon), the file name, and a
// "KIND · SIZE" line. The tile body opens the enlarged preview; download and
// remove sit in a hover/focus overlay on desktop and inline trailing controls
// in compact mobile rows so they never obscure the thumbnail.
function NoteAttachmentTile({
  attachment,
  canRemove,
  compact,
  imageUrl,
  onDownloadAttachment,
  onOpenAttachment,
  onRemoveAttachment,
  status,
  storageKey,
  syncing,
}: {
  attachment: DocumentAttachment;
  canRemove: boolean;
  compact: boolean;
  imageUrl: string | undefined;
  onDownloadAttachment: (slotId: string) => void;
  onOpenAttachment: (slotId: string) => void;
  onRemoveAttachment: (slotId: string) => void;
  status: DocumentAttachmentStatus | undefined;
  storageKey: string | undefined;
  /** The document is syncing, which is how a lost copy is fetched again. */
  syncing: boolean;
}) {
  const tileUrl = useAttachmentTileUrl(storageKey, imageUrl);
  const fileType = getAttachmentFileType({
    mimeType: attachment.mimeType,
    name: attachment.name,
  });
  const { Icon } = fileType;
  const removeLabel = NOTE_DOCUMENT_LABELS.removeAttachment(attachment.name);
  const badgeLabel = attachmentBadgeLabel(status, syncing);

  return (
    <li className="note-document-attachment">
      <button
        type="button"
        className="note-document-attachment-open"
        onClick={() => onOpenAttachment(attachment.slotId)}
        title={NOTE_DOCUMENT_LABELS.openAttachment(attachment.name)}
        aria-label={NOTE_DOCUMENT_LABELS.openAttachment(attachment.name)}
      >
        <span className="note-document-attachment-thumb">
          {tileUrl ? (
            <img
              className="note-document-attachment-thumb-image"
              src={tileUrl}
              alt=""
            />
          ) : (
            <Icon
              className="note-document-attachment-thumb-icon"
              aria-hidden
              size={compact ? 20 : 28}
            />
          )}
          {!compact && badgeLabel ? (
            <span className="note-document-attachment-badge">{badgeLabel}</span>
          ) : null}
        </span>
        <span className="note-document-attachment-info">
          <span
            className="note-document-attachment-name"
            title={attachment.name}
          >
            {attachment.name}
          </span>
          <span className="note-document-attachment-meta">
            <span className="note-document-attachment-detail">
              {fileType.kind} · {formatByteLength(attachment.byteLength)}
            </span>
            {compact && badgeLabel ? (
              <span className="note-document-attachment-badge">
                {badgeLabel}
              </span>
            ) : null}
          </span>
        </span>
      </button>
      <div className="note-document-attachment-tools">
        <NoteAttachmentDownloadButton
          name={attachment.name}
          onDownload={() => onDownloadAttachment(attachment.slotId)}
          syncing={syncing}
          unavailable={status === "unavailable"}
        />
        {canRemove ? (
          <button
            type="button"
            className="icon-button note-document-attachment-tool note-document-attachment-tool--remove"
            aria-label={removeLabel}
            title={removeLabel}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onRemoveAttachment(attachment.slotId);
            }}
            onMouseDown={(event) => {
              event.preventDefault();
            }}
          >
            <TrashIcon aria-hidden size={18} />
          </button>
        ) : null}
      </div>
    </li>
  );
}

// The attachments panel below the editor: a labelled dropzone whose header
// carries the count and attach controls. On desktop and tablet it stays open as
// a tile grid (or an empty hint line); on mobile compact view it collapses to a
// single-row footer bar so the note body owns the screen, expands on demand
// into compact scrollable rows, and hides completely on empty read-only notes.
export function NoteAttachmentsPanel({
  attachments,
  attachmentStatusBySlotId,
  attachmentStorageKeyBySlotId,
  canAttach,
  compact = false,
  dropzoneClassName,
  expanded = true,
  handleDragEnter,
  handleDragLeave,
  handleDragOver,
  handleDrop,
  handleDownloadAttachment,
  handleRemoveAttachment,
  imageUrlBySlotId,
  interactive,
  onOpenAttachment,
  onSelectBlob,
  onToggleExpanded,
  onUploadAttachment,
  previewNotice,
  syncing = false,
}: {
  attachments: ReadonlyArray<DocumentAttachment>;
  attachmentStatusBySlotId: NoteAttachmentStatusBySlotId;
  attachmentStorageKeyBySlotId: Readonly<Record<string, string>>;
  canAttach: boolean;
  compact?: boolean | undefined;
  dropzoneClassName: string | undefined;
  expanded?: boolean | undefined;
  handleDragEnter: (event: DragEvent<NoteDropzoneElement>) => void;
  handleDragLeave: (event: DragEvent<NoteDropzoneElement>) => void;
  handleDragOver: (event: DragEvent<NoteDropzoneElement>) => void;
  handleDrop: (event: DragEvent<NoteDropzoneElement>) => void;
  handleDownloadAttachment: (slotId: string) => void;
  handleRemoveAttachment: (slotId: string) => void;
  imageUrlBySlotId: NoteAttachmentImageUrlBySlotId;
  interactive: boolean;
  onOpenAttachment: (slotId: string) => void;
  onSelectBlob: (() => void) | undefined;
  onToggleExpanded?: (() => void) | undefined;
  onUploadAttachment: () => void;
  previewNotice?: AttachmentPreviewNoticeSource | undefined;
  syncing?: boolean | undefined;
}) {
  const listId = useId();
  const hasAttachments = attachments.length > 0;

  if (
    compact &&
    !hasAttachments &&
    !interactive &&
    !previewNotice?.attachFailed
  ) {
    return null;
  }

  const showList = hasAttachments && (!compact || expanded);

  return (
    <fieldset
      className={dropzoneClassName}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <NoteAttachmentsHeader
        attachments={attachments}
        attachmentStatusBySlotId={attachmentStatusBySlotId}
        compact={compact}
        expanded={expanded}
        hasAttachments={hasAttachments}
        interactive={interactive}
        listId={listId}
        onSelectBlob={onSelectBlob}
        onToggleExpanded={onToggleExpanded}
        onUploadAttachment={onUploadAttachment}
      />
      {previewNotice ? <AttachmentPreviewNotice {...previewNotice} /> : null}
      {showList ? (
        <ul
          aria-label={NOTE_DOCUMENT_LABELS.attachments}
          className="note-document-attachments"
          id={listId}
        >
          {attachments.map((attachment) => (
            <NoteAttachmentTile
              key={attachment.slotId}
              attachment={attachment}
              canRemove={canAttach && interactive}
              compact={compact}
              imageUrl={imageUrlBySlotId[attachment.slotId]}
              storageKey={attachmentStorageKeyBySlotId[attachment.slotId]}
              onDownloadAttachment={handleDownloadAttachment}
              onOpenAttachment={onOpenAttachment}
              onRemoveAttachment={handleRemoveAttachment}
              status={attachmentStatusBySlotId[attachment.slotId]}
              syncing={syncing}
            />
          ))}
        </ul>
      ) : !hasAttachments && !compact ? (
        <div className="note-document-attachments-empty">
          <span className="note-document-attachments-empty-title">
            {NOTE_DOCUMENT_LABELS.attachmentsEmpty}
          </span>
          {interactive ? (
            <span className="note-document-attachments-empty-hint">
              {NOTE_DOCUMENT_LABELS.attachmentsEmptyHint}
            </span>
          ) : null}
        </div>
      ) : null}
    </fieldset>
  );
}
