import type { ContainerMetadataRevalidation } from "../../../workflows/container-contents/containerPersistence";
import {
  needsContainerMetadataSyncPass,
  type syncContainerMetadataState,
} from "../../../workflows/container-contents/metadata";
import type { ContainerState } from "../../../workflows/container-contents/remoteHydration";
import { isMetadataQueuedForRead } from "./metadataRevalidation";
import type { ContainerContentsStoreSyncState } from "./syncAgentTypes";

export async function selectFoldersForMetadataSync(input: {
  candidates: ReadonlyArray<ContainerState>;
  isCurrent: () => boolean;
  state: ContainerContentsStoreSyncState;
  syncContainerMetadata?: typeof syncContainerMetadataState | undefined;
}): Promise<{
  folders: ReadonlyArray<ContainerState>;
  owedByDocumentId: ReadonlyMap<string, ContainerMetadataRevalidation> | null;
} | null> {
  const { candidates, isCurrent, state } = input;
  if (
    candidates.length === 0 ||
    input.syncContainerMetadata !== undefined ||
    typeof state.persistence.listContainerIdsWithPendingUpdates !==
      "function" ||
    typeof state.persistence.listContainerMetadataRevalidations !== "function"
  ) {
    return { folders: candidates, owedByDocumentId: null };
  }
  const execSql = state.runtime.infra.execSql;
  const [pendingIds, owedRows] = await Promise.all([
    state.persistence.listContainerIdsWithPendingUpdates(
      execSql,
      candidates.map((candidate) => candidate.container.id),
    ),
    state.persistence.listContainerMetadataRevalidations(execSql),
  ]);
  if (!isCurrent()) return null;
  const pendingSet = new Set(pendingIds);
  const owedByDocumentId = new Map(
    owedRows.map((row) => [row.documentId, row]),
  );
  const folders = candidates.filter((candidate) => {
    const docId = candidate.record.documentId;
    return needsContainerMetadataSyncPass(candidate, {
      forceReadSync:
        isMetadataQueuedForRead(state, docId) ||
        (typeof docId === "string" && owedByDocumentId.has(docId)),
      hasPendingUpdates: pendingSet.has(candidate.container.id),
    });
  });
  return { folders, owedByDocumentId };
}
