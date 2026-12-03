import {
  currentMetadataPullContinuation,
  hasCurrentContainerMetadataReadState,
} from "./metadataPersistence";
import {
  isMetadataPullOwed,
  shouldDeferMetadataQueuedWrites,
} from "./metadataQueuedWriteDeferral";
import type { ContainerMetadataState } from "./metadataTypes";

export function needsContainerMetadataSyncPass(
  metadataState: ContainerMetadataState,
  options: {
    readonly forceReadSync?: boolean | undefined;
    readonly hasPendingUpdates: boolean;
  },
): boolean {
  // Mirrors `syncContainerMetadataState`'s `!documentId -> null` guard so
  // `selectFoldersForMetadataSync` skips folders with no remote metadata id.
  if (!metadataState.record.documentId) return false;
  const hasActivePendingUpdates =
    options.hasPendingUpdates &&
    !shouldDeferMetadataQueuedWrites(metadataState);
  return (
    hasActivePendingUpdates ||
    isMetadataPullOwed(metadataState) ||
    currentMetadataPullContinuation(metadataState) !== null ||
    Boolean(metadataState.record.pullContinuationRecoveryRequired) ||
    Boolean(options.forceReadSync) ||
    !hasCurrentContainerMetadataReadState(metadataState.record)
  );
}
