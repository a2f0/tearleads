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

/**
 * Realtime hints after which a cached writer projection may cite a stale
 * manifest: a container mutation (grant, rekey, recite, ...) or the gateway's
 * dependent-path notice. An eviction resync also drops the previously held
 * projection before revalidation; its later parent-only hint names no child.
 */
export function isContainerProjectionInvalidationHint(event: unknown): boolean {
  if (typeof event !== "object" || event === null) return false;
  const type = Reflect.get(event, "type");
  return (
    type === "container_mutation_created" ||
    type === "container_path_changed" ||
    type === "container_children_changed" ||
    type === "resync_required"
  );
}
