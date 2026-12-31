import type {
  EngineApplyDocumentSessionEditInput,
  EngineCheckedDocumentFile,
  EngineCloseDocumentSessionResult,
  EngineContactSummary,
  EngineDeleteDocumentResult,
  EngineDeviceEnrollmentSummary,
  EngineDocumentFileRef,
  EngineDocumentHistoryItem,
  EngineDocumentSessionSnapshot,
  EngineIndexBackfillBatchResult,
  EngineInspectDocumentHistoryInput,
  EngineInspectDocumentHistoryResult,
  EngineListLocalIntentsOptions,
  EngineLocalCopyCondition,
  EngineLocalIntentSummary,
  EngineLocalPolicyHistoryPage,
  EngineLocalPolicyHistoryPageInput,
  EngineLocalSyncNoticeSummary,
  EngineOpenDocumentSessionInput,
  EngineOrgReadModelResult,
  EngineOrgSyncPausesResult,
  EngineRecordSecurityIncidentInput,
  EngineResolveDisplayIdentitiesInput,
  EngineResolveDisplayIdentitiesResult,
  EngineSecurityIncidentSummary,
  EngineSliceId,
  EngineSliceParamsMap,
  EngineSliceRevisionEntry,
  EngineSliceSnapshot,
  EngineWasmContainerSummary,
} from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEngineWorkflowRequest,
  CoLocatedRustEngineWorkflowResultPayload,
} from "../coLocatedRustEngineWorkflowProtocol";
import type {
  CoLocatedRustEngineMutationRequest,
  CoLocatedRustEngineMutationResultPayload,
} from "./coLocatedRustEngineMutationProtocol";
import type {
  CoLocatedRustEngineQueryRequest,
  CoLocatedRustEngineQueryResultPayload,
} from "./coLocatedRustEngineQueryProtocol";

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
      readonly method: "deleteDocument";
      readonly localId: string;
      readonly force?: boolean;
      readonly onlyIf?: EngineLocalCopyCondition;
      readonly purgeBlobs?: boolean;
    }
  | {
      readonly id: number;
      readonly method: "checkDocumentFiles";
      readonly files: ReadonlyArray<EngineDocumentFileRef>;
      readonly localId: string;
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
  | {
      readonly id: number;
      readonly method: "resolveDisplayIdentities";
      readonly input: EngineResolveDisplayIdentitiesInput;
    }
  | {
      readonly id: number;
      readonly method: "getLocalPolicyHistoryPage";
      readonly input: EngineLocalPolicyHistoryPageInput;
    }
  | { readonly id: number; readonly method: "listOrgSyncPauses" }
  | {
      readonly id: number;
      readonly method: "setOrgSyncPause";
      readonly organizationId: string;
      readonly paused: boolean;
      readonly resumeNonce?: string;
    }
  | ({
      readonly id: number;
      readonly method: "listLocalIntents";
    } & EngineListLocalIntentsOptions)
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

export type CoLocatedRustEngineExtraResultPayload =
  | {
      readonly kind: "container";
      readonly container: EngineWasmContainerSummary | null;
    }
  | {
      readonly kind: "documentDeleted";
      readonly result: EngineDeleteDocumentResult;
    }
  | {
      readonly kind: "documentFilesChecked";
      readonly files: ReadonlyArray<EngineCheckedDocumentFile>;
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
      readonly kind: "displayIdentities";
      readonly identities: EngineResolveDisplayIdentitiesResult;
    }
  | {
      readonly kind: "localPolicyHistoryPage";
      readonly page: EngineLocalPolicyHistoryPage | null;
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
