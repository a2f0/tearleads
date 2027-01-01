import type {
  DocumentAttachment,
  DocumentAttachmentStatus,
} from "@tearleads/client-sdk";
import {
  ArrowsClockwiseIcon,
  DownloadSimpleIcon,
  TrashIcon,
} from "../../components/icons/themedIcons";
import { formatByteLength } from "../../utils/formatByteLength";
import { getAttachmentFileType } from "../shared/attachmentFileType";
import { useAttachmentTileUrl } from "../shared/useAttachmentTileUrl";
import { NOTE_DOCUMENT_LABELS } from "./noteDocumentLabels";

// A lost copy reads as syncing while the document's sync fetches it again.
export function shownAttachmentStatus(
  status: DocumentAttachmentStatus | undefined,
  syncing: boolean,
): DocumentAttachmentStatus | undefined {
  return syncing && status === "unavailable" ? "syncing" : status;
}

function attachmentBadgeLabel(
  status: DocumentAttachmentStatus | undefined,
): string | null {
  if (status === "syncing") return NOTE_DOCUMENT_LABELS.attachmentSyncing;
  if (status === "intent-mismatch")
    return NOTE_DOCUMENT_LABELS.attachmentDiffers;
  if (status === "unavailable")
    return NOTE_DOCUMENT_LABELS.attachmentUnavailable;
  return null;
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
export function NoteAttachmentTile({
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
  const badgeLabel = attachmentBadgeLabel(
    shownAttachmentStatus(status, syncing),
  );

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
