import type {
  DocumentAttachment,
  DocumentAttachmentStatus,
  DocumentSnapshot,
} from "@tearleads/client-sdk";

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
/**
 * The document names no file. Its import may have been cut short or still run,
 * the file may be on its way from another device, or this is a saved copy of a
 * version, which never has one. Nothing here tells which.
 */
export const FILE_DOCUMENT_NO_FILE_NOTICE =
  "This document has no file. If an import was interrupted, import the file again.";
/** The same, for somebody who cannot import a file here. */
export const FILE_DOCUMENT_NO_FILE_READ_ONLY_NOTICE =
  "This document has no file.";

/**
 * Whether a document without an attachment is really missing its file: its
 * content is here, and it is not held back for an import. An import that takes
 * longer than that wait can still add the file. Every import records the file's
 * name and size, so a document with only blank fields has not reached this
 * device yet and cannot say.
 */
export function expectsNoFile(
  document: Pick<
    DocumentSnapshot,
    "ready" | "structuredFields" | "waitsForFile"
  >,
): boolean {
  return (
    document.ready &&
    document.waitsForFile !== true &&
    Object.values(document.structuredFields).some((value) => value.length > 0)
  );
}

/**
 * The held file is the latest slot with local bytes; report a differing one,
 * or a later one whose held file is missing or damaged. A document without any
 * slot is reported too, once it no longer waits for an import to add one.
 */
export function resolveFileDocumentAttachmentNotice(input: {
  attachments: ReadonlyArray<Pick<DocumentAttachment, "slotId">>;
  attachmentStatusBySlotId: Readonly<Record<string, DocumentAttachmentStatus>>;
  attachmentStorageKeyBySlotId: Readonly<Record<string, string>>;
  canImport: boolean;
  /** See {@link expectsNoFile}. */
  expectsNoFile: boolean;
}): string | null {
  if (input.attachments.length === 0 && input.expectsNoFile) {
    return input.canImport
      ? FILE_DOCUMENT_NO_FILE_NOTICE
      : FILE_DOCUMENT_NO_FILE_READ_ONLY_NOTICE;
  }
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
