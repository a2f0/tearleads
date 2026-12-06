import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import type { MaterializedContainerRekeyPlan } from "../../../data/containers/shared/types";
import type { SyncRemoteDocumentResult } from "../../../data/documents/shared/sync/documentSyncTypes";
import type { DocumentSyncPullContinuation } from "../../../data/documents/shared/sync/syncPagination";
import type { PendingUpdateRecord } from "../../../data/persistence/documents/records";

export type DocumentSyncContainerRekeyBuilder = (
  writerProjection: DocumentWriterProjectionResponse,
  verification: { readonly persistVerificationCheckpoints: false },
) => Promise<readonly MaterializedContainerRekeyPlan[]>;

export interface RemoteDocumentSyncAttemptState {
  pendingUpdates: readonly PendingUpdateRecord[];
  pullContinuation: DocumentSyncPullContinuation | undefined;
  recoveryPendingUpdatesById: Map<string, PendingUpdateRecord>;
  reusableWriterProjection: DocumentWriterProjectionResponse | null;
}

export type RemoteDocumentSyncAttemptOutcome =
  | { kind: "complete"; result: SyncRemoteDocumentResult | null }
  | { kind: "recover"; updates: Map<string, PendingUpdateRecord> }
  | {
      kind: "retry";
      nextWriterProjection?:
        | DocumentWriterProjectionResponse
        | null
        | undefined;
      pullContinuation: DocumentSyncPullContinuation | undefined;
    };
