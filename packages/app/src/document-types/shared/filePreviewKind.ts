import { isPdfMimeType } from "@tearleads/app-domain/document-types/shared/documentAttachmentUtils";

/**
 * How a file's bytes are previewed. This is the only place that decides which
 * files have a preview: the Blob Browser, file documents, and note attachments
 * each switch over it exhaustively, so a file previews in all of them or in
 * none, and a new kind does not compile until each one draws it.
 */
export type FilePreviewKind = "audio" | "image" | "pdf" | "text" | "video";

const TEXT_APPLICATION_MIME_TYPES: ReadonlySet<string> = new Set([
  "application/javascript",
  "application/json",
  "application/xml",
]);

/** The preview a file of this type gets, or null when it has none. */
export function getFilePreviewKind(
  mimeType: string | null | undefined,
): FilePreviewKind | null {
  const normalized = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";

  if (normalized.startsWith("image/")) {
    return "image";
  }
  if (normalized.startsWith("audio/")) {
    return "audio";
  }
  if (normalized.startsWith("video/")) {
    return "video";
  }
  if (isPdfMimeType(normalized)) {
    return "pdf";
  }
  if (
    normalized.startsWith("text/") ||
    TEXT_APPLICATION_MIME_TYPES.has(normalized)
  ) {
    return "text";
  }
  return null;
}

/**
 * Whether a preview grows into the space it is given. An audio player has
 * nothing to grow, so it keeps the height of its controls.
 */
export function filePreviewFillsPane(kind: FilePreviewKind): boolean {
  return kind !== "audio";
}
