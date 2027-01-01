import type {
  DocumentAttachment,
  DocumentAttachmentStatus,
} from "@tearleads/client-sdk";
import { isDatabaseUnavailableError } from "@tearleads/client-sdk";
import {
  useCompactRoutedMode,
  useWindowTitleBarAction,
} from "@tearleads/windowing";
import { useCallback, useMemo, useState } from "react";
import { DownloadSimpleIcon } from "../../../components/icons/themedIcons";
import { MiniAppStatus } from "../../../components/mini-app/MiniAppLayout";
import { classNames } from "../../../components/shared/classNames";
import { useFileSaver } from "../../../providers/file-saver/FileSaverProvider";
import { useFileViewer } from "../../../providers/file-viewer/FileViewerProvider";
import { useTearleadsRuntime } from "../../../providers/sdk/TearleadsProvider";
import {
  useDocument,
  useDocumentReadOnly,
} from "../../../stores/documents/DocumentsProvider";
import { AttachmentActionButton } from "../AttachmentActionButton";
import {
  FILE_DOCUMENT_ATTACHMENT_NOTICES,
  resolveFileDocumentAttachmentNotice,
  shouldReportMissingFile,
} from "./fileDocumentAttachmentNotice";
import "./FileDocument.css";
import {
  StructuredDocument,
  useStructuredDocumentEditAction,
  useStructuredDocumentEditing,
} from "../structured/StructuredDocument";
import { FileDocumentDetailsSection } from "./FileDocumentDetails";
import {
  type FileDocumentPdfPreview,
  FileDocumentPdfPreviewPanel,
  useFileDocumentPdfPreview,
} from "./FileDocumentPdfPreview";
import {
  type FileDocumentPreview,
  FileDocumentPreviewPanel,
  useFileDocumentPreview,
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
import { filePreviewFillsPane } from "./filePreviewKind";

const FILE_DOCUMENT_DOWNLOAD_ICON = (
  <DownloadSimpleIcon aria-hidden size={18} />
);
const NO_EXTRA_FIELDS: ReadonlyArray<FileDocumentExtraField> = [];
const FILE_DOCUMENT_DOWNLOAD_LABEL = "Download";

function FileDocumentNotices(params: {
  readonly attachmentNotice: string | null;
  readonly downloadError: string | null;
  readonly onRetryDownload?: (() => void) | undefined;
  readonly retryingDownload: boolean;
}) {
  const { attachmentNotice, downloadError, onRetryDownload, retryingDownload } =
    params;
  if (!attachmentNotice && !onRetryDownload && !downloadError) {
    return null;
  }
  return (
    <div className="file-document-notices">
      {attachmentNotice ? (
        <MiniAppStatus as="span" tone="muted">
          {attachmentNotice}
        </MiniAppStatus>
      ) : null}
      {onRetryDownload ? (
        <AttachmentActionButton
          label="Retry Download"
          loading={retryingDownload}
          onClick={onRetryDownload}
        />
      ) : null}
      {downloadError ? (
        <MiniAppStatus as="span" tone="error">
          {downloadError}
        </MiniAppStatus>
      ) : null}
    </div>
  );
}

export function FileDocumentFields({
  attachmentNotice = null,
  canWrite,
  compactLayout,
  downloadDisabled,
  downloadError,
  editDisabled,
  fileName,
  filePreview,
  hideEdit = false,
  isEditing,
  pdfPreview,
  onCommitFileName,
  onDownload,
  onRetryDownload,
  retryingDownload = false,
  onToggleEditing,
  readFields,
}: {
  attachmentNotice?: string | null | undefined;
  canWrite: boolean;
  compactLayout?: boolean | undefined;
  downloadDisabled: boolean;
  downloadError: string | null;
  editDisabled: boolean;
  fileName: string;
  filePreview?: FileDocumentPreview | null | undefined;
  // Removes the Edit control entirely (host-forced read-only, e.g. Trash). The
  // Download control stays available since it is a read action.
  hideEdit?: boolean | undefined;
  isEditing: boolean;
  pdfPreview?: FileDocumentPdfPreview | null | undefined;
  onCommitFileName: (value: string) => void;
  onDownload: () => void;
  /** Fetch an unavailable file from the server again. */
  onRetryDownload?: (() => void) | undefined;
  retryingDownload?: boolean | undefined;
  onToggleEditing: () => void;
  readFields: ReadonlyArray<FileDocumentField>;
}) {
  const compactRoutedMode = useCompactRoutedMode();
  const compact = compactLayout ?? compactRoutedMode;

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

  // A picture, text, or a PDF takes the pane's spare height; audio (and a view
  // with no preview at all) keeps the plain content-height stack on desktop.
  // On compact mobile, any preview (audio included) claims the pane above the
  // collapsible Details tray so metadata never chews up the screen.
  const fillsPane =
    (filePreview != null && filePreviewFillsPane(filePreview.kind)) ||
    pdfPreview != null;
  const hasPreview = filePreview != null || pdfPreview != null;

  return (
    <div
      className={classNames(
        "file-document-fields",
        fillsPane && "file-document-fields--fill",
        compact && hasPreview && "file-document-fields--compact-fill",
        compact && !hasPreview && "file-document-fields--compact-no-preview",
      )}
    >
      {/* The preview is the point of the view: render it above the metadata so
          it lands on top without a scroll. */}
      {filePreview ? (
        <FileDocumentPreviewPanel
          onDownload={downloadDisabled ? undefined : onDownload}
          preview={filePreview}
        />
      ) : null}
      {pdfPreview ? <FileDocumentPdfPreviewPanel preview={pdfPreview} /> : null}
      <FileDocumentNotices
        attachmentNotice={attachmentNotice}
        downloadError={downloadError}
        onRetryDownload={onRetryDownload}
        retryingDownload={retryingDownload}
      />
      <FileDocumentDetailsSection
        canWrite={canWrite}
        compact={compact}
        fallbackMimeType={
          filePreview?.attachment.mimeType ?? pdfPreview?.attachment.mimeType
        }
        fileName={fileName}
        hasPreview={hasPreview}
        isEditing={isEditing}
        onCommitFileName={onCommitFileName}
        readFields={readFields}
      />
    </div>
  );
}

// The held file (latest slot with local bytes) drives both the download
// handler and the differs notice; an unavailable one offers a retry.
function useFileDocumentAttachmentState(input: {
  attachments: ReadonlyArray<DocumentAttachment>;
  attachmentStatusBySlotId: Readonly<Record<string, DocumentAttachmentStatus>>;
  attachmentStorageKeyBySlotId: Readonly<Record<string, string>>;
  canImport: boolean;
  shouldReportMissingFile: boolean;
  requestRemoteSync: () => void;
}) {
  const {
    attachments,
    attachmentStatusBySlotId,
    attachmentStorageKeyBySlotId,
    canImport,
    shouldReportMissingFile: reportMissingFile,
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
        canImport,
        shouldReportMissingFile: reportMissingFile,
      }),
    [
      attachments,
      attachmentStatusBySlotId,
      attachmentStorageKeyBySlotId,
      canImport,
      reportMissingFile,
    ],
  );
  // A retry fetches the recorded file again; it needs no write access.
  const retryDownload =
    attachmentNotice === FILE_DOCUMENT_ATTACHMENT_NOTICES.unavailable
      ? input.requestRemoteSync
      : undefined;
  return { attachmentNotice, downloadable, retryDownload };
}

// The inline preview of the held file, if any; a PDF has a viewer of its own.
function useFileDocumentPreviews(input: {
  attachments: ReadonlyArray<DocumentAttachment>;
  attachmentStorageKeyBySlotId: Readonly<Record<string, string>>;
}) {
  const { infra, util } = useTearleadsRuntime();
  const fileViewer = useFileViewer();
  const filePreview = useFileDocumentPreview({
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
  return { filePreview, pdfPreview };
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
  const document = useDocument();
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
    syncing,
  } = document;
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
      canImport: canWrite,
      shouldReportMissingFile: shouldReportMissingFile(document),
      requestRemoteSync,
    });
  const { filePreview, pdfPreview } = useFileDocumentPreviews({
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
    retryingDownload: syncing,
    canWrite,
    commitFileName,
    downloadError,
    downloadable,
    fileName,
    filePreview,
    handleDownload,
    isEditing,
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

  // Only inline text previews carry DOM-searchable content; PDFs own their own
  // pdf.js Find bar, while photos, videos, audio, and binary files have no body
  // text worth exposing a Find affordance for.
  return (
    <StructuredDocument
      findEnabled={
        model.ready &&
        model.pdfPreview === null &&
        model.filePreview?.kind === "text"
      }
      fields={
        <FileDocumentFields
          attachmentNotice={model.attachmentNotice}
          canWrite={model.canWrite}
          downloadDisabled={model.downloadable === null}
          downloadError={model.downloadError}
          editDisabled={!model.ready || !model.canWrite}
          fileName={model.fileName}
          filePreview={model.filePreview}
          hideEdit={readOnly}
          isEditing={model.isEditing}
          pdfPreview={model.pdfPreview}
          onCommitFileName={model.commitFileName}
          onDownload={model.handleDownload}
          onRetryDownload={model.retryDownload}
          retryingDownload={model.retryingDownload}
          onToggleEditing={model.toggleEditing}
          readFields={model.readFields}
        />
      }
    />
  );
}
