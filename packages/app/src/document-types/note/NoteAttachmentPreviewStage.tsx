import { isAutomaticBlobPreviewAllowed } from "@tearleads/app-domain/document-types/shared/documentAttachmentUtils";
import type { DocumentAttachment } from "@tearleads/client-sdk";
import { MiniAppStatus } from "../../components/mini-app/MiniAppLayout";
import { classNames } from "../../components/shared/classNames";
import { useFileViewer } from "../../providers/file-viewer/FileViewerProvider";
import { useLog } from "../../providers/logging/LogProvider";
import { useTearleadsRuntime } from "../../providers/sdk/TearleadsProvider";
import { formatByteLength } from "../../utils/formatByteLength";
import type { getAttachmentFileType } from "../shared/attachmentFileType";
import {
  FileDocumentPdfPreviewPanel,
  useFileDocumentPdfPreview,
} from "../shared/file/FileDocumentPdfPreview";
import {
  FileDocumentPreviewPanel,
  useFileDocumentPreview,
} from "../shared/file/FileDocumentPreview";
import {
  filePreviewFillsPane,
  getFilePreviewKind,
} from "../shared/file/filePreviewKind";
import { DocumentFindInBody } from "../shared/find/DocumentFindScope";
import { NOTE_DOCUMENT_LABELS } from "./noteDocumentLabels";

interface HeldAttachment {
  attachment: DocumentAttachment;
  storageKey: string;
}

type StageView = "file" | "pdf" | "placeholder";

/** Which panel draws the attachment, or the placeholder when none can. */
function stageView(attachment: DocumentAttachment): StageView {
  const kind = getFilePreviewKind(attachment.mimeType);
  switch (kind) {
    case "pdf":
      return "pdf";
    case "audio":
    case "text":
    case "video":
      return isAutomaticBlobPreviewAllowed(attachment) ? "file" : "placeholder";
    // An image with a URL opens in the full-screen viewer, never here.
    case "image":
    case null:
      return "placeholder";
    default:
      return assertNever(kind);
  }
}

/** Whether the attachment's preview grows into the panel it is given. */
export function noteAttachmentPreviewFills(
  attachment: DocumentAttachment,
): boolean {
  const kind = getFilePreviewKind(attachment.mimeType);
  return (
    kind !== null &&
    stageView(attachment) !== "placeholder" &&
    filePreviewFillsPane(kind)
  );
}

// Each preview mounts only for the opened attachment, so a note with several
// files reads and renders just the selected one. Closing the overlay releases it.
function usePreviewSource({ attachment, storageKey }: HeldAttachment) {
  const { infra } = useTearleadsRuntime();
  const { logError } = useLog();
  return {
    attachments: [attachment],
    attachmentStorageKeyBySlotId: { [attachment.slotId]: storageKey },
    blobStore: infra.blobStore,
    logError,
  };
}

function NoteAttachmentPdfPreview(held: HeldAttachment) {
  const fileViewer = useFileViewer();
  const preview = useFileDocumentPdfPreview({
    ...usePreviewSource(held),
    fileViewer,
  });

  // The pane header's Find box searches the note, so the PDF keeps its own.
  return preview ? (
    <DocumentFindInBody>
      <FileDocumentPdfPreviewPanel preview={preview} />
    </DocumentFindInBody>
  ) : null;
}

function NoteAttachmentFilePreview(held: HeldAttachment) {
  const preview = useFileDocumentPreview(usePreviewSource(held));
  return preview ? <FileDocumentPreviewPanel preview={preview} /> : null;
}

function NoteAttachmentPlaceholder({
  attachment,
  fileType,
}: {
  attachment: DocumentAttachment;
  fileType: ReturnType<typeof getAttachmentFileType>;
}) {
  const { Icon } = fileType;
  const tooLarge =
    getFilePreviewKind(attachment.mimeType) !== null &&
    !isAutomaticBlobPreviewAllowed(attachment);
  return (
    <div className="note-attachment-preview-placeholder">
      <Icon aria-hidden size={64} weight="thin" />
      <span className="note-attachment-preview-placeholder-kind">
        {fileType.kind}
      </span>
      <span className="note-attachment-preview-placeholder-size">
        {formatByteLength(attachment.byteLength)}
      </span>
      <span className="note-attachment-preview-placeholder-hint">
        {tooLarge
          ? NOTE_DOCUMENT_LABELS.previewTooLarge
          : NOTE_DOCUMENT_LABELS.previewNoPreview}
      </span>
    </div>
  );
}

export function NoteAttachmentPreviewStage({
  attachment,
  fileType,
  storageKey,
}: {
  attachment: DocumentAttachment;
  fileType: ReturnType<typeof getAttachmentFileType>;
  storageKey: string | undefined;
}) {
  const view = stageView(attachment);
  const Preview =
    view === "pdf" ? NoteAttachmentPdfPreview : NoteAttachmentFilePreview;

  return (
    <div
      className={classNames(
        "note-attachment-preview-stage",
        noteAttachmentPreviewFills(attachment) &&
          "note-attachment-preview-stage--fill",
      )}
    >
      {view === "placeholder" ? (
        <NoteAttachmentPlaceholder
          attachment={attachment}
          fileType={fileType}
        />
      ) : storageKey ? (
        <Preview
          key={storageKey}
          attachment={attachment}
          storageKey={storageKey}
        />
      ) : (
        <MiniAppStatus>
          {view === "pdf"
            ? NOTE_DOCUMENT_LABELS.previewWaitingPdf
            : NOTE_DOCUMENT_LABELS.previewWaiting}
        </MiniAppStatus>
      )}
    </div>
  );
}

function assertNever(value: never): never {
  throw new Error(`Unhandled file preview kind: ${JSON.stringify(value)}`);
}
