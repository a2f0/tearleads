import type {
  DocumentAttachment,
  DocumentAttachmentStatus,
  DocumentSnapshot,
} from "@tearleads/client-sdk";

/**
 * Attachment notices shown on a file document view:
 * - `differs`: held file bytes are a validly signed attachment whose digest
 *   differs from the document's recorded version (`intent-mismatch`).
 * - `unavailable`: held file is missing or damaged on this device.
 * - `noFile` / `noFileReadOnly`: the document names no file; its import may
 *   have been cut short or still run, the file may be on its way from another
 *   device, or this is a saved copy of a version, which never has one.
 */
export const FILE_DOCUMENT_ATTACHMENT_NOTICES = {
  differs: "This file differs from the document's recorded version.",
  noFile:
    "This document has no file. If an import was interrupted, import the file again.",
  noFileReadOnly: "This document has no file.",
  unavailable: "This file is missing or damaged on this device.",
} as const;

/**
 * Whether a document without an attachment should report a missing file: its
 * content is here, and it is not held back for an import. An import that takes
 * longer than that wait can still add the file. Every import records the file's
 * name and size, so a document with only blank fields has not reached this
 * device yet and cannot say.
 */
export function shouldReportMissingFile(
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
  /** See {@link shouldReportMissingFile}. */
  shouldReportMissingFile: boolean;
}): string | null {
  if (input.attachments.length === 0 && input.shouldReportMissingFile) {
    return input.canImport
      ? FILE_DOCUMENT_ATTACHMENT_NOTICES.noFile
      : FILE_DOCUMENT_ATTACHMENT_NOTICES.noFileReadOnly;
  }
  for (let index = input.attachments.length - 1; index >= 0; index -= 1) {
    const attachment = input.attachments[index];
    if (
      input.attachmentStatusBySlotId[attachment?.slotId ?? ""] === "unavailable"
    )
      return FILE_DOCUMENT_ATTACHMENT_NOTICES.unavailable;
    if (!attachment || !input.attachmentStorageKeyBySlotId[attachment.slotId]) {
      continue;
    }
    return input.attachmentStatusBySlotId[attachment.slotId] ===
      "intent-mismatch"
      ? FILE_DOCUMENT_ATTACHMENT_NOTICES.differs
      : null;
  }
  return null;
}
