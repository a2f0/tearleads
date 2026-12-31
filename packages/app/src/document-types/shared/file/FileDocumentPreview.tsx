import {
  isAutomaticBlobPreviewAllowed,
  readAutomaticPreviewBlobBytes,
} from "@tearleads/app-domain/document-types/shared/documentAttachmentUtils";
import {
  type BlobStore,
  type DocumentAttachment,
  isDatabaseUnavailableError,
} from "@tearleads/client-sdk";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  MiniAppImageViewer,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import { classNames } from "../../../components/shared/classNames";
import type { BackgroundAudioTrack } from "../../../host/BackgroundAudioPlayer";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { MediaPreview, type MediaPreviewKind } from "../MediaPreview";
import {
  decodeTextPreview,
  TextPreview,
  type TextPreviewContent,
} from "../TextPreview";
import {
  type FilePreviewKind,
  filePreviewFillsPane,
  getFilePreviewKind,
} from "./filePreviewKind";
import "./FileDocument.css";

/** Every kind but a PDF, which has a viewer and a panel of its own. */
type InlinePreviewKind = Exclude<FilePreviewKind, "pdf">;

type ReadyPreviewContent =
  | {
      readonly kind: MediaPreviewKind;
      readonly status: "ready";
      readonly url: string;
    }
  | (TextPreviewContent & { readonly kind: "text"; readonly status: "ready" });

type FileDocumentPreviewContent =
  | { readonly status: "loading" }
  /** The bytes are missing, too large for a preview, or could not be read. */
  | { readonly status: "unavailable" }
  | ReadyPreviewContent;

interface PreviewCandidate {
  readonly attachment: DocumentAttachment;
  readonly kind: InlinePreviewKind;
  readonly storageKey: string;
}

export interface FileDocumentPreview {
  readonly attachment: DocumentAttachment;
  readonly audioTrack?: BackgroundAudioTrack | undefined;
  readonly content: FileDocumentPreviewContent;
  readonly kind: InlinePreviewKind;
}

type AttachmentStorageKeyBySlotId = Readonly<Record<string, string>>;
type LogError = (message: string | Error, cause?: unknown) => void;

const LOADING_CONTENT: FileDocumentPreviewContent = { status: "loading" };
const UNAVAILABLE_CONTENT: FileDocumentPreviewContent = {
  status: "unavailable",
};

/** The latest attachment held on this device that previews inline. */
export function resolveFileDocumentPreviewCandidate(
  attachments: ReadonlyArray<DocumentAttachment>,
  attachmentStorageKeyBySlotId: AttachmentStorageKeyBySlotId,
): PreviewCandidate | null {
  for (let index = attachments.length - 1; index >= 0; index -= 1) {
    const attachment = attachments[index];
    const storageKey = attachment
      ? attachmentStorageKeyBySlotId[attachment.slotId]
      : undefined;
    const kind = getFilePreviewKind(attachment?.mimeType);
    if (
      attachment &&
      storageKey &&
      kind !== null &&
      kind !== "pdf" &&
      isAutomaticBlobPreviewAllowed(attachment)
    ) {
      return { attachment, kind, storageKey };
    }
  }

  return null;
}

function usePreviewContent(params: {
  blobStore: BlobStore;
  candidate: PreviewCandidate | null;
  deferAudioRead: boolean;
  logError: LogError;
}): FileDocumentPreviewContent {
  const { blobStore, candidate, deferAudioRead, logError } = params;
  const kind = candidate?.kind ?? null;
  const mimeType = candidate?.attachment.mimeType;
  const storageKey = candidate?.storageKey ?? null;
  const [loaded, setLoaded] = useState<{
    readonly content: FileDocumentPreviewContent;
    readonly storageKey: string;
  } | null>(null);
  // Read when a load fails: a new callback must not restart the load.
  const logErrorRef = useRef(logError);
  logErrorRef.current = logError;

  useEffect(() => {
    setLoaded(null);
    if (kind === null || storageKey === null) {
      return;
    }
    if (kind === "audio" && deferAudioRead) {
      setLoaded({
        content: { kind: "audio", status: "ready", url: "" },
        storageKey,
      });
      return;
    }

    let cancelled = false;
    let objectUrl: string | null = null;
    const finish = (content: FileDocumentPreviewContent) =>
      setLoaded({ content, storageKey });

    // The held byte source's own size gates the read; the intent's
    // `byteLength` above is only a pre-filter (see readAutomaticPreviewBlobBytes).
    void readAutomaticPreviewBlobBytes(blobStore, storageKey)
      .then((bytes) => {
        if (cancelled) {
          return;
        }
        if (!bytes) {
          finish(UNAVAILABLE_CONTENT);
          return;
        }
        if (kind === "text") {
          finish({ ...decodeTextPreview(bytes), kind, status: "ready" });
          return;
        }

        objectUrl = URL.createObjectURL(
          new Blob([bytes], {
            type: mimeType ?? "application/octet-stream",
          }),
        );
        finish({ kind, status: "ready", url: objectUrl });
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        // The database going away mid-read (identity switch, Explorer retry)
        // is a benign outcome, not a defect worth a diagnostics event.
        if (!isDatabaseUnavailableError(error)) {
          logErrorRef.current("Failed to load file preview", error);
        }
        finish(UNAVAILABLE_CONTENT);
      });

    return () => {
      cancelled = true;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [blobStore, deferAudioRead, kind, mimeType, storageKey]);

  // Until the effect runs for a new file, the previous one's content stays out.
  return loaded !== null && loaded.storageKey === storageKey
    ? loaded.content
    : LOADING_CONTENT;
}

export function useFileDocumentPreview(params: {
  attachmentStorageKeyBySlotId: AttachmentStorageKeyBySlotId;
  attachments: ReadonlyArray<DocumentAttachment>;
  blobStore: BlobStore;
  logError: LogError;
}): FileDocumentPreview | null {
  const { attachmentStorageKeyBySlotId, attachments, blobStore, logError } =
    params;
  const deferAudioRead =
    useOptionalAppHostConfig()?.backgroundAudioPlayer !== undefined;
  const candidate = useMemo(
    () =>
      resolveFileDocumentPreviewCandidate(
        attachments,
        attachmentStorageKeyBySlotId,
      ),
    [attachments, attachmentStorageKeyBySlotId],
  );
  const content = usePreviewContent({
    blobStore,
    candidate,
    deferAudioRead,
    logError,
  });

  return useMemo(
    () =>
      candidate
        ? {
            attachment: candidate.attachment,
            audioTrack:
              candidate.kind === "audio"
                ? {
                    fileName: candidate.attachment.name,
                    mimeType: candidate.attachment.mimeType,
                    readBytes: () =>
                      readAutomaticPreviewBlobBytes(
                        blobStore,
                        candidate.storageKey,
                      ),
                    title: candidate.attachment.name,
                    trackId: candidate.storageKey,
                  }
                : undefined,
            content,
            kind: candidate.kind,
          }
        : null,
    [blobStore, candidate, content],
  );
}

function ReadyPreview(params: {
  audioTrack?: BackgroundAudioTrack | undefined;
  content: ReadyPreviewContent;
  label: string;
  onOpenImage: () => void;
}) {
  const { audioTrack, content, label, onOpenImage } = params;
  if (content.kind === "text") {
    return (
      <TextPreview className="file-document-text-preview" content={content} />
    );
  }

  const media = (
    <MediaPreview
      audioTrack={content.kind === "audio" ? audioTrack : undefined}
      className="file-document-media-preview"
      kind={content.kind}
      label={label}
      url={content.url}
    />
  );
  return content.kind === "image" ? (
    <button
      aria-label="Open full screen"
      className="file-document-preview-open"
      onClick={onOpenImage}
      title="Open full screen"
      type="button"
    >
      {media}
    </button>
  ) : (
    media
  );
}

export function FileDocumentPreviewPanel(params: {
  onDownload?: (() => void) | undefined;
  preview: FileDocumentPreview;
}) {
  const { attachment, audioTrack, content, kind } = params.preview;
  const [viewerOpen, setViewerOpen] = useState(false);
  const imageUrl =
    content.status === "ready" && content.kind === "image" ? content.url : null;

  return (
    <>
      <section
        className={classNames(
          "file-document-preview",
          !filePreviewFillsPane(kind) && "file-document-preview--inline",
        )}
        aria-label="File preview"
      >
        <div
          aria-busy={content.status === "loading" || undefined}
          className="file-document-preview-frame"
        >
          {content.status === "ready" ? (
            <ReadyPreview
              audioTrack={audioTrack}
              content={content}
              label={attachment.name}
              onOpenImage={() => setViewerOpen(true)}
            />
          ) : (
            <MiniAppStatus as="span" tone="muted">
              {content.status === "loading"
                ? "Loading preview..."
                : "Couldn't load this preview. You can still download the file."}
            </MiniAppStatus>
          )}
        </div>
      </section>
      {viewerOpen && imageUrl !== null ? (
        <MiniAppImageViewer
          label={attachment.name}
          onClose={() => setViewerOpen(false)}
          onDownload={params.onDownload}
          url={imageUrl}
        />
      ) : null}
    </>
  );
}
