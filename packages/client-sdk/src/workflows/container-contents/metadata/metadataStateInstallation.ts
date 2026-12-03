import type { ContainerDocumentRecord } from "../containerPersistence";
import { resetMetadataQueuedWriteDeferral } from "./metadataQueuedWriteDeferral";
import type { ContainerMetadataState } from "./metadataTypes";

export function installContainerMetadataRecord(
  metadataState: ContainerMetadataState,
  record: ContainerDocumentRecord,
): void {
  if (metadataState.record.documentId !== record.documentId) {
    resetMetadataQueuedWriteDeferral(metadataState);
  }
  metadataState.record = record;
  metadataState.pullContinuation = record.pullContinuation ?? null;
}
