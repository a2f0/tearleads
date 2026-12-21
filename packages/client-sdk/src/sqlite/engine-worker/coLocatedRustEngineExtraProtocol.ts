import type {
  EngineApplyDocumentSessionEditInput,
  EngineCloseDocumentSessionResult,
  EngineContactSummary,
  EngineContainerTombstoneResult,
  EngineDeleteDocumentResult,
  EngineDeviceEnrollmentSummary,
  EngineDocumentHistoryItem,
  EngineDocumentSessionSnapshot,
  EngineIndexBackfillBatchResult,
  EngineInspectDocumentHistoryInput,
  EngineInspectDocumentHistoryResult,
  EngineLocalCopyCondition,
  EngineLocalIntentSummary,
  EngineLocalSyncNoticeSummary,
  EngineOpenDocumentSessionInput,
  EngineOrgReadModelResult,
  EngineOrgSyncPausesResult,
  EngineRecordSecurityIncidentInput,
  EngineSecurityIncidentSummary,
  EngineSliceId,
  EngineSliceParamsMap,
  EngineSliceRevisionEntry,
  EngineSliceSnapshot,
  EngineWasmContainerSummary,
} from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEngineMutationRequest,
  CoLocatedRustEngineMutationResultPayload,
} from "./coLocatedRustEngineMutationProtocol";
import type {
  CoLocatedRustEngineQueryRequest,
  CoLocatedRustEngineQueryResultPayload,
} from "./coLocatedRustEngineQueryProtocol";
import type {
  CoLocatedRustEngineWorkflowRequest,
  CoLocatedRustEngineWorkflowResultPayload,
} from "./coLocatedRustEngineWorkflowProtocol";

export type CoLocatedRustGetSliceSnapshotRequest = {
  readonly [K in EngineSliceId]: {
    readonly id: number;
    readonly method: "getSliceSnapshot";
    readonly slice: K;
    readonly params?: EngineSliceParamsMap[K];
  };
}[EngineSliceId];

export type CoLocatedRustEngineExtraRequest =
  | {
      readonly id: number;
      readonly method: "getContainer";
      readonly containerId: string;
    }
  | {
      readonly id: number;
      readonly method: "listChildContainers";
      readonly parentId: string;
    }
  | {
      readonly id: number;
      readonly method: "deleteContainers";
      readonly ids: ReadonlyArray<string>;
      readonly force?: boolean;
    }
  | {
      readonly id: number;
      readonly method: "searchContainers";
      readonly query: string;
      readonly limit?: number;
    }
  | {
      readonly id: number;
      readonly method: "recordContainerTombstone";
      readonly containerId: string;
      readonly reason: "deleted" | "access_revoked";
      readonly updatedAt?: string;
    }
  | {
      readonly id: number;
      readonly method: "deleteDocument";
      readonly localId: string;
      readonly force?: boolean;
      readonly onlyIf?: EngineLocalCopyCondition;
      readonly purgeBlobs?: boolean;
    }
  | {
      readonly id: number;
      readonly method: "setDocumentContainerLinks";
      readonly localId: string;
      readonly containerIds: ReadonlyArray<string>;
    }
  | {
      readonly id: number;
      readonly method: "listDocumentContainerLinks";
      readonly localId: string;
    }
  | {
      readonly id: number;
      readonly method: "listDocumentHistory";
      readonly localId: string;
      readonly includePayloads?: boolean;
      readonly limit?: number;
    }
  | {
      readonly id: number;
      readonly method: "listContacts";
      readonly containerId?: string;
      readonly limit?: number;
    }
  | {
      readonly id: number;
      readonly method: "getOrgReadModel";
      readonly organizationId: string;
      readonly requesterUserId?: string;
    }
  | { readonly id: number; readonly method: "listOrgSyncPauses" }
  | {
      readonly id: number;
      readonly method: "setOrgSyncPause";
      readonly organizationId: string;
      readonly paused: boolean;
      readonly resumeNonce?: string;
    }
  | {
      readonly id: number;
      readonly method: "listLocalIntents";
      readonly lane?: string;
      readonly status?: string;
      readonly limit?: number;
    }
  | { readonly id: number; readonly method: "listLocalSyncNotices" }
  | {
      readonly id: number;
      readonly method: "listSecurityIncidents";
      readonly limit?: number;
    }
  | {
      readonly id: number;
      readonly method: "recordSecurityIncident";
      readonly input: EngineRecordSecurityIncidentInput;
    }
  | {
      readonly id: number;
      readonly method: "getDeviceEnrollment";
      readonly identityTrustDomain: string;
      readonly userId: string;
    }
  | {
      readonly id: number;
      readonly method: "openDocumentSession";
      readonly params: Omit<EngineOpenDocumentSessionInput, "runtimePeerSeed">;
    }
  | {
      readonly id: number;
      readonly method: "applyDocumentSessionEdit";
      readonly params: EngineApplyDocumentSessionEditInput;
    }
  | {
      readonly id: number;
      readonly method: "closeDocumentSession";
      readonly localId: string;
      readonly discardUnsaved?: boolean;
    }
  | {
      readonly id: number;
      readonly method: "inspectDocumentHistory";
      readonly params: EngineInspectDocumentHistoryInput;
    }
  | {
      readonly id: number;
      readonly method: "runIndexBackfillBatch";
      readonly batchLimit?: number;
      readonly readOnly?: boolean;
      readonly afterDocumentLocalId?: string;
    }
  | { readonly id: number; readonly method: "listSliceRevisions" }
  | CoLocatedRustGetSliceSnapshotRequest
  | CoLocatedRustEngineMutationRequest
  | CoLocatedRustEngineQueryRequest
  | CoLocatedRustEngineWorkflowRequest;

type OmitRequestId<T> = T extends { readonly id: number }
  ? Omit<T, "id">
  : never;

export type CoLocatedRustEngineExtraCommand =
  OmitRequestId<CoLocatedRustEngineExtraRequest>;

export type CoLocatedRustEngineExtraResultPayload =
  | {
      readonly kind: "container";
      readonly container: EngineWasmContainerSummary | null;
    }
  | { readonly kind: "containersDeleted"; readonly deletedCount: number }
  | {
      readonly kind: "containerSearchResults";
      readonly containerIds: ReadonlyArray<string>;
    }
  | {
      readonly kind: "containerTombstone";
      readonly tombstone: EngineContainerTombstoneResult;
    }
  | {
      readonly kind: "documentDeleted";
      readonly result: EngineDeleteDocumentResult;
    }
  | {
      readonly kind: "documentContainerLinks";
      readonly containerIds: ReadonlyArray<string>;
    }
  | {
      readonly kind: "documentHistory";
      readonly updates: ReadonlyArray<EngineDocumentHistoryItem>;
    }
  | {
      readonly kind: "contacts";
      readonly contacts: ReadonlyArray<EngineContactSummary>;
    }
  | {
      readonly kind: "orgReadModel";
      readonly readModel: EngineOrgReadModelResult;
    }
  | {
      readonly kind: "orgSyncPauses";
      readonly pauses: EngineOrgSyncPausesResult;
    }
  | {
      readonly kind: "orgSyncPauseUpdated";
      readonly organizationId: string;
      readonly paused: boolean;
      readonly pausedCount: number;
    }
  | {
      readonly kind: "localIntents";
      readonly intents: ReadonlyArray<EngineLocalIntentSummary>;
    }
  | {
      readonly kind: "localSyncNotices";
      readonly notices: ReadonlyArray<EngineLocalSyncNoticeSummary>;
    }
  | {
      readonly kind: "securityIncidents";
      readonly incidents: ReadonlyArray<EngineSecurityIncidentSummary>;
    }
  | {
      readonly kind: "securityIncidentRecorded";
      readonly incident: EngineSecurityIncidentSummary | null;
    }
  | {
      readonly kind: "deviceEnrollment";
      readonly enrollment: EngineDeviceEnrollmentSummary | null;
    }
  | {
      readonly kind: "documentSessionSnapshot";
      readonly snapshot: EngineDocumentSessionSnapshot;
    }
  | {
      readonly kind: "documentSessionClosed";
      readonly result: EngineCloseDocumentSessionResult;
    }
  | {
      readonly kind: "documentHistoryInspected";
      readonly result: EngineInspectDocumentHistoryResult;
    }
  | {
      readonly kind: "indexBackfillBatch";
      readonly result: EngineIndexBackfillBatchResult;
    }
  | {
      readonly kind: "sliceRevisions";
      readonly revisions: ReadonlyArray<EngineSliceRevisionEntry>;
    }
  | {
      readonly kind: "sliceSnapshot";
      readonly snapshot: EngineSliceSnapshot;
    }
  | CoLocatedRustEngineMutationResultPayload
  | CoLocatedRustEngineQueryResultPayload
  | CoLocatedRustEngineWorkflowResultPayload;
