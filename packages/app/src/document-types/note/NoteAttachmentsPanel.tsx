import type {
  DocumentAttachment,
  DocumentAttachmentStatus,
} from "@tearleads/client-sdk";
import { type DragEvent, useId } from "react";
import { FileArrowUpIcon, StackIcon } from "../../components/icons/themedIcons";
import { MiniAppButton } from "../../components/mini-app/MiniAppLayout";
import { classNames } from "../../components/shared/classNames";
import { AttachmentActionButton } from "../shared/AttachmentActionButton";
import {
  AttachmentPreviewNotice,
  type AttachmentPreviewNoticeSource,
} from "../shared/AttachmentPreviewNotice";
import { CompactDrawerToggle } from "../shared/CompactDrawerToggle";
import "./NoteAttachmentsCompact.css";
import "./NoteDocument.css";
import {
  NoteAttachmentTile,
  shownAttachmentStatus,
} from "./NoteAttachmentTile";
import { NOTE_DOCUMENT_LABELS } from "./noteDocumentLabels";

export type NoteDropzoneElement = HTMLFieldSetElement | HTMLLabelElement;
export type NoteAttachmentImageUrlBySlotId = Readonly<Record<string, string>>;
export type NoteAttachmentStatusBySlotId = Readonly<
  Record<string, DocumentAttachmentStatus>
>;

// Highest-priority status across attachments so a collapsed compact drawer
// still signals missing, differing, or syncing copies at a glance.
function compactSummaryBadgeLabel(
  attachments: ReadonlyArray<DocumentAttachment>,
  attachmentStatusBySlotId: NoteAttachmentStatusBySlotId,
  syncing: boolean,
): string | null {
  let hasDiffers = false;
  let hasSyncing = false;
  for (const attachment of attachments) {
    const status = shownAttachmentStatus(
      attachmentStatusBySlotId[attachment.slotId],
      syncing,
    );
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
  syncing,
}: {
  attachments: ReadonlyArray<DocumentAttachment>;
  attachmentStatusBySlotId: NoteAttachmentStatusBySlotId;
  expanded: boolean;
  interactive: boolean;
  listId: string;
  onSelectBlob: (() => void) | undefined;
  onToggleExpanded: (() => void) | undefined;
  onUploadAttachment: () => void;
  syncing: boolean;
}) {
  const summaryBadge = !expanded
    ? compactSummaryBadgeLabel(attachments, attachmentStatusBySlotId, syncing)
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
  syncing: boolean;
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
        syncing={syncing}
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
