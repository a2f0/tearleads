import { mergeVersionVectors } from "@tearleads/loro";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import type { DocumentCreateSeedResponse } from "@tearleads/validators/response";
import {
  type CreateRemoteDocumentResult,
  committedUpdateVersions,
  DOCUMENTS_APP_KIND,
  type DocumentRecord,
  emitReleasedDocumentListings,
  type PendingUpdateRecord,
  recordCommittedDocumentSeedProgress,
  releaseDeferredDocumentDiscoveries,
} from "../../../../workflows/documents";
import { persistDocument } from "../persistence";
import type {
  DocumentState,
  DocumentStoreState,
  PersistedDocumentRecord,
  SaveDocumentRecordOptions,
} from "../state";
import type { DocumentStoreSyncGeneration } from "./syncGeneration";

/** A create's seed; `onCommitted` runs once its settlement persists. */
export interface CreateSeed {
  readonly onCommitted: () => void;
  readonly update: PendingUpdateRecord;
}

/**
 * A create's deferred first update, for its attachment bind to carry:
 * `onSigned` receives it signed, once the created identity persists.
 */
export interface DeferredBindSeed {
  readonly onSigned: (request: DocumentSyncRequest) => void;
  readonly update: PendingUpdateRecord;
}

/**
 * How a request that committed `seedUpdate` (a create's seed, or the deferred
 * first update an attachment bind carried) settles it: the row is accepted,
 * the commit position is the one its first sync would have recorded, and the
 * outgoing marker and frontier advance over it as the coverage pass would
 * have (see `prepareDocumentOutgoingCoverage`). Null when the request did not
 * commit the seed (a plain fallback or an adoption): the row stays queued and
 * syncs as before.
 */
function committedSeedSettlement(input: {
  readonly committed: DocumentCreateSeedResponse | undefined;
  readonly liveRecord: DocumentRecord | null;
  readonly pendingBaseVersion: string | null;
  readonly seedUpdate: PendingUpdateRecord | undefined;
}): {
  readonly baseVersion: string;
  readonly options: SaveDocumentRecordOptions;
  readonly patch: Partial<DocumentRecord>;
} | null {
  const { committed, seedUpdate } = input;
  if (
    !seedUpdate ||
    input.pendingBaseVersion === null ||
    !committed?.acceptedOutgoingUpdateIds.includes(seedUpdate.id)
  ) {
    return null;
  }
  const baseVersion = mergeVersionVectors([
    input.pendingBaseVersion,
    seedUpdate.partialEndVersionVector,
  ]);
  const liveFrontier = input.liveRecord?.snapshotEndVersion ?? "";
  const livePendingBase = input.liveRecord?.pendingBaseVersion ?? "";
  const pendingBaseVersion = mergeVersionVectors([
    ...(livePendingBase.length > 0 ? [livePendingBase] : []),
    baseVersion,
  ]);
  return {
    baseVersion,
    options: {
      acceptedPendingUpdateIds: [seedUpdate.id],
      clearSyncFailure: true,
      // The server committed the seed, so the record has seen its span.
      committedVersions: committedUpdateVersions([seedUpdate]),
      pendingBaseVersionOverride: pendingBaseVersion,
      preserveSnapshotStructuredFields: true,
      preserveSnapshotText: true,
    },
    patch: {
      lastCommitLsn: committed.commitLsn,
      snapshotEndVersion: mergeVersionVectors([
        ...(liveFrontier.length > 0 ? [liveFrontier] : []),
        baseVersion,
      ]),
    },
  };
}

/**
 * As the coverage pass does: merge, so a concurrent local write that
 * advanced the in-memory marker is never moved backwards.
 */
function advancePendingBaseVersion(
  state: DocumentStoreState,
  baseVersion: string,
): void {
  if (state.pendingBaseVersion !== null) {
    state.pendingBaseVersion = mergeVersionVectors([
      state.pendingBaseVersion,
      baseVersion,
    ]);
  }
}

function preserveLivePendingBaseVersion(
  liveRecord: DocumentRecord | null,
  pendingBaseVersion: string | null,
): string | undefined {
  const livePendingBase = liveRecord?.pendingBaseVersion ?? "";
  if (livePendingBase.length === 0) return undefined;
  return pendingBaseVersion !== null && pendingBaseVersion.length > 0
    ? mergeVersionVectors([livePendingBase, pendingBaseVersion])
    : livePendingBase;
}

/**
 * Persists a just-created remote identity (documentId and content keys), and
 * settles the create's seed when it committed. Preserves the optimistic
 * snapshot fields: the user may have kept typing during the round trip.
 */
export async function persistCreatedRemoteDocument(input: {
  readonly created: CreateRemoteDocumentResult;
  readonly currentDoc: DocumentState;
  readonly generation: DocumentStoreSyncGeneration | undefined;
  readonly seed: CreateSeed | undefined;
  readonly state: DocumentStoreState;
}): Promise<PersistedDocumentRecord | null> {
  const { state } = input;
  const settlement = committedSeedSettlement({
    committed: input.created.response?.initialSync,
    liveRecord: state.record,
    pendingBaseVersion: state.pendingBaseVersion,
    seedUpdate: input.seed?.update,
  });
  const unseededPendingBaseVersion = settlement
    ? undefined
    : preserveLivePendingBaseVersion(state.record, state.pendingBaseVersion);
  const createdDocumentId = input.created.persistedState.documentId;
  const seedUpdateId = input.seed?.update.id;
  let releasedContainerIds: readonly string[] = [];
  const persisted = await persistDocument(
    state,
    input.currentDoc,
    { ...input.created.persistedState, ...settlement?.patch },
    {
      ...settlement?.options,
      ...(unseededPendingBaseVersion !== undefined
        ? { pendingBaseVersionOverride: unseededPendingBaseVersion }
        : {}),
      assignsCreatedRemoteDocumentId: true,
      preserveSnapshotStructuredFields: true,
      preserveSnapshotText: true,
    },
    input.generation,
    createdDocumentId
      ? async (transactionExecSql) => {
          // The create made its committed seed the document's only update,
          // so the cursor a first pull would have left is known without it.
          if (settlement && seedUpdateId) {
            await recordCommittedDocumentSeedProgress(transactionExecSql, {
              documentId: createdDocumentId,
              scope: { appKind: DOCUMENTS_APP_KIND, localId: state.localId },
              seedUpdateId,
            });
          }
          // A listing that named the document while this create was pending
          // was deferred. The record holds the id now, so it applies: after
          // an adoption it is what places the record where a peer moved it.
          releasedContainerIds = await releaseDeferredDocumentDiscoveries(
            transactionExecSql,
            createdDocumentId,
          );
        }
      : undefined,
  );
  if (persisted && createdDocumentId && releasedContainerIds.length > 0) {
    emitReleasedDocumentListings(state.runtime.state.domainScope, {
      containerIds: releasedContainerIds,
      documentId: createdDocumentId,
    });
  }
  if (persisted && settlement) {
    advancePendingBaseVersion(state, settlement.baseVersion);
    input.seed?.onCommitted();
  }
  return persisted;
}

/**
 * Settles the deferred first update an attachment bind carried once the
 * bind's acknowledgement names it. Otherwise the row stays queued and syncs
 * on its own, as it did before a bind could carry it. Returns whether the
 * row settled.
 */
export async function persistBindCarriedSeed(input: {
  readonly committed: DocumentCreateSeedResponse | undefined;
  readonly currentDoc: DocumentState;
  readonly generation: DocumentStoreSyncGeneration;
  readonly state: DocumentStoreState;
  /** Rechecked as the durable mutation starts. */
  readonly stillCurrent: () => boolean;
  readonly update: PendingUpdateRecord;
}): Promise<boolean> {
  const { state } = input;
  const settlement = committedSeedSettlement({
    committed: input.committed,
    liveRecord: state.record,
    pendingBaseVersion: state.pendingBaseVersion,
    seedUpdate: input.update,
  });
  if (!settlement) return false;
  const persisted = await persistDocument(
    state,
    input.currentDoc,
    settlement.patch,
    { ...settlement.options, stillCurrent: input.stillCurrent },
    input.generation,
  );
  if (!persisted) return false;
  advancePendingBaseVersion(state, settlement.baseVersion);
  return true;
}
