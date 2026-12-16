import { bytesToBase64 } from "@tearleads/encoding";
import { getImportBlobMetadata, versionVectorsEqual } from "@tearleads/loro";
import type { PendingUpdateFields } from "../persistence/documents/records";

export {
  isDocumentMutationCreatedEvent,
  isDocumentUpdateCreatedEvent,
} from "./documentSyncEvents";

export function createPendingUpdateFields(
  update: Uint8Array,
): PendingUpdateFields | null {
  if (update.byteLength === 0) {
    return null;
  }

  const { partialEndVersionVector, partialStartVersionVector } =
    getImportBlobMetadata(update);

  // A Loro delta that encodes no ops still serializes to a small non-empty blob
  // (~22 bytes) with start == end version vectors, so the byteLength guard above
  // does not catch it. Such an update produces zero spans server-side, which the
  // frontier diff treats as permanently "missing" and re-sends to every reader
  // on every sync forever. Drop it: a zero-span update carries nothing.
  if (versionVectorsEqual(partialStartVersionVector, partialEndVersionVector)) {
    return null;
  }

  return {
    updateData: bytesToBase64(update),
    partialStartVersionVector,
    partialEndVersionVector,
  };
}
