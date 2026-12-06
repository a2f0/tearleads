import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import type { MaterializedContainerRekeyPlan } from "../../../data/containers/shared/types";
import type { SyncRemoteDocumentResult } from "../../../data/documents/shared/sync/documentSyncTypes";
import type { DocumentSyncPullContinuation } from "../../../data/documents/shared/sync/syncPagination";
import type { PendingUpdateRecord } from "../../../data/persistence/documents/records";

export type DocumentSyncContainerRekeyBuilder = (
  writerProjection: DocumentWriterProjectionResponse,
  verification: { readonly persistVerificationCheckpoints: false },
) => Promise<readonly MaterializedContainerRekeyPlan[]>;

export type StaleCarriedEpochRetryBudget = "available" | "spent";

export interface RemoteDocumentSyncAttemptState {
  readonly pendingUpdates: readonly PendingUpdateRecord[];
  readonly pullContinuation: DocumentSyncPullContinuation | undefined;
  readonly recoveryPendingUpdatesById: Map<string, PendingUpdateRecord>;
  readonly reusableWriterProjection: DocumentWriterProjectionResponse | null;
  readonly staleEpochRetry: StaleCarriedEpochRetryBudget;
}

export type RemoteDocumentSyncAttemptOutcome =
  | {
      readonly kind: "complete";
      readonly result: SyncRemoteDocumentResult | null;
    }
  | {
      readonly kind: "recover";
      readonly updates: Map<string, PendingUpdateRecord>;
    }
  | {
      readonly kind: "retry";
      readonly pullContinuation: DocumentSyncPullContinuation | undefined;
    }
  | {
      readonly kind: "retry_with_projection";
      readonly pullContinuation: DocumentSyncPullContinuation | undefined;
      readonly writerProjection: DocumentWriterProjectionResponse;
    };

/**
 * Pure transition for the document sync retry loop: preserves the
 * `staleEpochRetry` budget across ordinary retries and spends it once when a
 * stale-epoch 400 recovery hands back a fresh server projection.
 */
export function transitionRemoteDocumentSyncAttemptState(
  state: RemoteDocumentSyncAttemptState,
  outcome: Exclude<
    RemoteDocumentSyncAttemptOutcome,
    { readonly kind: "complete" }
  >,
): RemoteDocumentSyncAttemptState {
  switch (outcome.kind) {
    case "retry":
      return {
        ...state,
        pullContinuation: outcome.pullContinuation,
        reusableWriterProjection: null,
      };
    case "retry_with_projection":
      return {
        ...state,
        pullContinuation: outcome.pullContinuation,
        reusableWriterProjection: outcome.writerProjection,
        staleEpochRetry: "spent",
      };
    case "recover":
      return {
        ...state,
        pendingUpdates: [],
        recoveryPendingUpdatesById: outcome.updates,
        reusableWriterProjection: null,
      };
  }
}
