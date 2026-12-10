import type {
  DocumentAttachment,
  DocumentAttachmentStatus,
} from "@tearleads/client-sdk";
import { isDatabaseUnavailableError } from "@tearleads/client-sdk";
import { useWindowTitleBarAction } from "@tearleads/windowing";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { DownloadSimpleIcon } from "../../components/icons/themedIcons";
import {
  MiniAppInput,
  MiniAppStatus,
} from "../../components/mini-app/MiniAppLayout";
import {
  MiniAppRow,
  MiniAppRowStack,
  MiniAppRowText,
} from "../../components/mini-app/rows/MiniAppRow";
import { useFileSaver } from "../../providers/file-saver/FileSaverProvider";
import { useFileViewer } from "../../providers/file-viewer/FileViewerProvider";
import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import {
  useDocument,
  useDocumentReadOnly,
} from "../../stores/documents/DocumentsProvider";
import { AttachmentActionButton } from "./AttachmentActionButton";
import "./FileDocument.css";
import {
  type FileDocumentPdfPreview,
  FileDocumentPdfPreviewPanel,
  useFileDocumentPdfPreview,
} from "./FileDocumentPdfPreview";
import {
  type FileDocumentMediaPreview,
  FileDocumentMediaPreviewPanel,
  useFileDocumentMediaPreview,
} from "./FileDocumentPreview";
import {
  type FileDocumentExtraField,
  type FileDocumentField,
  useFileDocumentReadFields,
} from "./fileDocumentReadFields";
import {
  downloadResolvedAttachment,
  resolveDownloadableAttachment,
} from "./fileDownload";
import {
  StructuredDocument,
  useStructuredDocumentEditAction,
  useStructuredDocumentEditing,
} from "./StructuredDocument";

const FILE_DOCUMENT_EMPTY_VALUE = "—";
const FILE_DOCUMENT_DOWNLOAD_ICON = (
  <DownloadSimpleIcon aria-hidden size={18} />
);
const NO_EXTRA_FIELDS: ReadonlyArray<FileDocumentExtraField> = [];

// A metadata field is rendered, never an input: size, MIME type, and the like
// are derived from the uploaded bytes and are not user-editable.
function FileDocumentReadRow(params: FileDocumentField) {
  const trimmed = params.value.trim();
  return (
    <MiniAppRow density="roomy">
      <MiniAppRowStack>
        <strong>{params.label}</strong>
        <MiniAppRowText muted title={trimmed.length > 0 ? trimmed : undefined}>
          {trimmed.length > 0 ? params.value : FILE_DOCUMENT_EMPTY_VALUE}
        </MiniAppRowText>
      </MiniAppRowStack>
    </MiniAppRow>
  );
}

// The file name is the one editable field — renaming a file is renaming its
// document. In view mode it renders like every other row; in edit mode the row
// swaps its value text for an input that commits the rename on blur.
function FileDocumentNameRow(params: {
  disabled: boolean;
  isEditing: boolean;
  label: string;
  onCommit: (value: string) => void;
  value: string;
}) {
  const { disabled, isEditing, label, onCommit, value } = params;
  const inputId = useId();
  const [localValue, setLocalValue] = useState(value);
  // Re-sync on toggle too, so re-entering edit always opens on the canonical
  // name (and a reverted empty edit does not linger).
  useEffect(() => {
    setLocalValue(value);
  }, [value, isEditing]);

  if (!isEditing) {
    return <FileDocumentReadRow label={label} value={value} />;
  }

  const commit = () => {
    const trimmed = localValue.trim();
    // A file must keep a name: an empty/whitespace rename reverts rather than
    // wiping the title to the "Untitled file" fallback.
    if (!disabled && trimmed !== "" && trimmed !== value) {
      onCommit(trimmed);
    } else {
      setLocalValue(value);
    }
  };

  return (
    <MiniAppRow density="roomy">
      <MiniAppRowStack>
        <label htmlFor={inputId}>
          <strong>{label}</strong>
        </label>
        <MiniAppInput
          id={inputId}
          aria-label={label}
          disabled={disabled}
          value={localValue}
          onChange={(event) => setLocalValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.currentTarget.blur();
            }
          }}
          onBlur={commit}
        />
      </MiniAppRowStack>
    </MiniAppRow>
  );
}

const FILE_DOCUMENT_DOWNLOAD_LABEL = "Download";
/**
 * Shown when the held file bytes are a validly signed attachment whose digest
 * differs from the one the document content records (an `intent-mismatch`
 * slot): the file the user sees is not the version the document describes.
 */
export const FILE_DOCUMENT_ATTACHMENT_DIFFERS_NOTICE =
  "This file differs from the document's recorded version.";
/** The held file is missing or damaged on this device (`unavailable`). */
export const FILE_DOCUMENT_ATTACHMENT_UNAVAILABLE_NOTICE =
  "This file is missing or damaged on this device.";

export function FileDocumentFields({
  attachmentNotice = null,
  canWrite,
  downloadDisabled,
  downloadError,
  editDisabled,
  fileName,
  hideEdit = false,
  isEditing,
  mediaPreview,
  pdfPreview,
  onCommitFileName,
  onDownload,
  onRetryDownload,
  onToggleEditing,
  readFields,
}: {
  attachmentNotice?: string | null | undefined;
  canWrite: boolean;
  downloadDisabled: boolean;
  downloadError: string | null;
  editDisabled: boolean;
  fileName: string;
  // Removes the Edit control entirely (host-forced read-only, e.g. Trash). The
  // Download control stays available since it is a read action.
  hideEdit?: boolean | undefined;
  isEditing: boolean;
  mediaPreview?: FileDocumentMediaPreview | null | undefined;
  pdfPreview?: FileDocumentPdfPreview | null | undefined;
  onCommitFileName: (value: string) => void;
  onDownload: () => void;
  /** Fetch an unavailable file from the server again. */
  onRetryDownload?: (() => void) | undefined;
  onToggleEditing: () => void;
  readFields: ReadonlyArray<FileDocumentField>;
}) {
  // Edit and Download are pane-header toolbar actions (rendered in the window
  // and routed chrome), not body buttons. Edit sits left of Download via the
  // higher priority the shared edit action registers with.
  useStructuredDocumentEditAction({
    disabled: editDisabled,
    hidden: hideEdit,
    id: "file-document-toggle-edit",
    isEditing,
    onToggleEditing,
  });

  const downloadAction = useMemo(
    () => ({
      disabled: downloadDisabled,
      icon: FILE_DOCUMENT_DOWNLOAD_ICON,
      id: "file-document-download",
      label: FILE_DOCUMENT_DOWNLOAD_LABEL,
      onClick: onDownload,
      priority: 90,
    }),
    [downloadDisabled, onDownload],
  );
  useWindowTitleBarAction(downloadAction);

  // A picture or a PDF takes the pane's spare height; audio (and a view with no
  // preview at all) keeps the plain content-height stack.
  const fillsPane =
    (mediaPreview != null && mediaPreview.mediaKind !== "audio") ||
    pdfPreview != null;

  return (
    <div
      className={`file-document-fields${fillsPane ? " file-document-fields--fill" : ""}`}
    >
      {/* For media, the preview is the point of the view: render it above the
          metadata so it lands on top without a scroll. */}
      {mediaPreview ? (
        <FileDocumentMediaPreviewPanel
          onDownload={downloadDisabled ? undefined : onDownload}
          preview={mediaPreview}
        />
      ) : null}
      {pdfPreview ? <FileDocumentPdfPreviewPanel preview={pdfPreview} /> : null}
      {attachmentNotice ? (
        <MiniAppStatus as="span" tone="muted">
          {attachmentNotice}
        </MiniAppStatus>
      ) : null}
      {onRetryDownload ? (
        <AttachmentActionButton
          label="Retry Download"
          onClick={onRetryDownload}
        />
      ) : null}
      {downloadError ? (
        <MiniAppStatus as="span" tone="error">
          {downloadError}
        </MiniAppStatus>
      ) : null}
      <FileDocumentNameRow
        disabled={!canWrite}
        isEditing={isEditing}
        label="File Name"
        onCommit={onCommitFileName}
        value={fileName}
      />
      {/* Metadata rows are single-line label/value pairs; flow them into a
          responsive multi-column grid so short fields sit side by side instead
          of stacking into a tall column. */}
      <div className="file-document-metadata">
        {readFields.map((field) => (
          <FileDocumentReadRow
            key={field.label}
            label={field.label}
            value={field.value}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * The held file is the latest slot with local bytes; report a differing one,
 * or a later one whose held file is missing or damaged.
 */
export function resolveFileDocumentAttachmentNotice(input: {
  attachments: ReadonlyArray<Pick<DocumentAttachment, "slotId">>;
  attachmentStatusBySlotId: Readonly<Record<string, DocumentAttachmentStatus>>;
  attachmentStorageKeyBySlotId: Readonly<Record<string, string>>;
}): string | null {
  for (let index = input.attachments.length - 1; index >= 0; index -= 1) {
    const attachment = input.attachments[index];
    if (
      input.attachmentStatusBySlotId[attachment?.slotId ?? ""] === "unavailable"
    )
      return FILE_DOCUMENT_ATTACHMENT_UNAVAILABLE_NOTICE;
    if (!attachment || !input.attachmentStorageKeyBySlotId[attachment.slotId]) {
      continue;
    }
    return input.attachmentStatusBySlotId[attachment.slotId] ===
      "intent-mismatch"
      ? FILE_DOCUMENT_ATTACHMENT_DIFFERS_NOTICE
      : null;
  }
  return null;
}

// The held file (latest slot with local bytes) drives both the download
// handler and the differs notice; an unavailable one offers a retry.
function useFileDocumentAttachmentState(input: {
  attachments: ReadonlyArray<DocumentAttachment>;
  attachmentStatusBySlotId: Readonly<Record<string, DocumentAttachmentStatus>>;
  attachmentStorageKeyBySlotId: Readonly<Record<string, string>>;
  requestRemoteSync: () => void;
}) {
  const {
    attachments,
    attachmentStatusBySlotId,
    attachmentStorageKeyBySlotId,
  } = input;
  const downloadable = useMemo(
    () =>
      resolveDownloadableAttachment(attachments, attachmentStorageKeyBySlotId),
    [attachments, attachmentStorageKeyBySlotId],
  );
  const attachmentNotice = useMemo(
    () =>
      resolveFileDocumentAttachmentNotice({
        attachments,
        attachmentStatusBySlotId,
        attachmentStorageKeyBySlotId,
      }),
    [attachments, attachmentStatusBySlotId, attachmentStorageKeyBySlotId],
  );
  // A retry fetches the recorded file again; it needs no write access.
  const retryDownload =
    attachmentNotice === FILE_DOCUMENT_ATTACHMENT_UNAVAILABLE_NOTICE
      ? input.requestRemoteSync
      : undefined;
  return { attachmentNotice, downloadable, retryDownload };
}

// The inline picture, media, or PDF preview of the held file, if any.
function useFileDocumentPreviews(input: {
  attachments: ReadonlyArray<DocumentAttachment>;
  attachmentStorageKeyBySlotId: Readonly<Record<string, string>>;
}) {
  const { infra, util } = useTearleadsRuntime();
  const fileViewer = useFileViewer();
  const mediaPreview = useFileDocumentMediaPreview({
    ...input,
    blobStore: infra.blobStore,
    logError: util.logError,
  });
  const pdfPreview = useFileDocumentPdfPreview({
    ...input,
    blobStore: infra.blobStore,
    fileViewer,
    logError: util.logError,
  });
  return { mediaPreview, pdfPreview };
}

// Derives everything the file view renders from the document store + runtime:
// the read-only metadata rows, the rename commit, the download handler, and the
// edit/download enablement. Kept as a hook so the component stays a thin shell.
function useFileDocument(params: {
  extraFields: ReadonlyArray<FileDocumentExtraField>;
  initialEditing?: boolean | undefined;
  title: string;
}) {
  const { extraFields, initialEditing, title } = params;
  const { infra, util } = useTearleadsRuntime();
  const fileSaver = useFileSaver();
  const {
    attachments,
    attachmentStatusBySlotId,
    attachmentStorageKeyBySlotId,
    canWrite,
    documentKind,
    ready,
    requestRemoteSync,
    setStructuredFields,
    structuredFields,
  } = useDocument();
  const [isEditing, , toggleEditing] = useStructuredDocumentEditing(
    ready && canWrite,
    initialEditing,
  );
  const [downloadError, setDownloadError] = useState<string | null>(null);

  const { fileName = "" } = structuredFields;
  const readFields = useFileDocumentReadFields({
    extraFields,
    structuredFields,
  });

  const { attachmentNotice, downloadable, retryDownload } =
    useFileDocumentAttachmentState({
      attachments,
      attachmentStatusBySlotId,
      attachmentStorageKeyBySlotId,
      requestRemoteSync,
    });
  const { mediaPreview, pdfPreview } = useFileDocumentPreviews({
    attachments,
    attachmentStorageKeyBySlotId,
  });

  const commitFileName = useCallback(
    (value: string) => {
      // documentKind is a file kind here (never "note"): the guard asserts that
      // and satisfies setStructuredFields' non-note signature.
      if (canWrite && documentKind !== "note") {
        void setStructuredFields(documentKind, { fileName: value });
      }
    },
    [canWrite, documentKind, setStructuredFields],
  );

  const handleDownload = useCallback(() => {
    if (!downloadable) {
      return;
    }
    setDownloadError(null);
    void downloadResolvedAttachment({
      attachment: downloadable,
      blobStore: infra.blobStore,
      fallbackFileName: fileName.trim() || title,
      fileSaver,
    })
      .then((succeeded) => {
        if (!succeeded) {
          setDownloadError(
            "This file's contents haven't downloaded to this device yet.",
          );
        }
      })
      .catch((error: unknown) => {
        // A blob-store read can fail (corrupt/unreadable local bytes); surface
        // it instead of leaving an unhandled rejection. A database released
        // mid-read by an identity switch is teardown, not a failed download.
        if (!isDatabaseUnavailableError(error)) {
          util.logError("Failed to download attachment", error);
        }
        setDownloadError("Couldn't download this file.");
      });
  }, [downloadable, fileName, fileSaver, infra.blobStore, title, util]);

  return {
    attachmentNotice,
    retryDownload,
    canWrite,
    commitFileName,
    downloadError,
    downloadable,
    fileName,
    handleDownload,
    isEditing,
    mediaPreview,
    pdfPreview,
    readFields,
    ready,
    toggleEditing,
  };
}

export function FileDocument(params: {
  extraFields?: ReadonlyArray<FileDocumentExtraField> | undefined;
  initialEditing?: boolean | undefined;
  title: string;
}) {
  const { extraFields = NO_EXTRA_FIELDS, initialEditing, title } = params;
  const model = useFileDocument({ extraFields, initialEditing, title });
  const readOnly = useDocumentReadOnly();

  return (
    <StructuredDocument
      findEnabled={model.ready && model.pdfPreview === null}
      fields={
        <FileDocumentFields
          attachmentNotice={model.attachmentNotice}
          canWrite={model.canWrite}
          downloadDisabled={model.downloadable === null}
          downloadError={model.downloadError}
          editDisabled={!model.ready || !model.canWrite}
          fileName={model.fileName}
          hideEdit={readOnly}
          isEditing={model.isEditing}
          mediaPreview={model.mediaPreview}
          pdfPreview={model.pdfPreview}
          onCommitFileName={model.commitFileName}
          onDownload={model.handleDownload}
          onRetryDownload={model.retryDownload}
          onToggleEditing={model.toggleEditing}
          readFields={model.readFields}
        />
      }
    />
  );
}
