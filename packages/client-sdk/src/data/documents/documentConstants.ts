import type { DocumentAttachment } from "./documentAttachment";

export const DEFAULT_DOCUMENT_ACCESS_EPOCH = 1;
export const DEFAULT_DOCUMENT_ID = "default";
export const DEFAULT_DOCUMENT_KIND = "note";
export const DOCUMENTS_APP_KIND = "documents";
export const REMOTELY_PURGED_BACKUP_PRESERVED_MESSAGE =
  "This document was permanently deleted remotely. Your backup copy was kept read-only on this device.";
// SDK-owned structured kind: the organization profile document every
// registration provisions. Homed in the data layer (like the "note" kind)
// so the projector registry can give it a stable untitled title on hosts
// that never register a projector for it.
export const ORGANIZATION_PROFILE_DOCUMENT_KIND = "organization_profile";
const DOCUMENT_SIGNER_DEVICE_ID_PREFIX = "signing-key:";

export function createDocumentSignerDeviceId(
  signingFingerprint: string,
): string {
  return `${DOCUMENT_SIGNER_DEVICE_ID_PREFIX}${signingFingerprint}`;
}

export function sameDocumentAttachments(
  left: ReadonlyArray<DocumentAttachment>,
  right: ReadonlyArray<DocumentAttachment>,
): boolean {
  return (
    left.length === right.length &&
    left.every((attachment, index) => {
      const nextAttachment = right[index];
      return (
        nextAttachment !== undefined &&
        attachment.slotId === nextAttachment.slotId &&
        attachment.contentSha256 === nextAttachment.contentSha256 &&
        attachment.name === nextAttachment.name &&
        attachment.byteLength === nextAttachment.byteLength &&
        attachment.mimeType === nextAttachment.mimeType
      );
    })
  );
}
