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
import type {
  EngineCommandOf,
  EngineRequestOf,
  EngineResultOf,
  WithoutRequestId,
} from "./engineMessageTypes";

export type CoLocatedRustGetSliceSnapshotRequest = {
  readonly [K in EngineSliceId]: {
    readonly id: number;
    readonly method: "getSliceSnapshot";
    readonly slice: K;
    readonly params?: EngineSliceParamsMap[K];
  };
}[EngineSliceId];

/** Single folders and documents. */
interface DocumentFields {
  readonly getContainer: { readonly containerId: string };
  readonly deleteDocument: {
    readonly localId: string;
    readonly force?: boolean;
    readonly onlyIf?: EngineLocalCopyCondition;
    readonly purgeBlobs?: boolean;
  };
  readonly checkDocumentFiles: {
    readonly files: ReadonlyArray<EngineDocumentFileRef>;
    readonly localId: string;
  };
  readonly listDocumentContainerLinks: { readonly localId: string };
  readonly listDocumentHistory: {
    readonly localId: string;
    readonly includePayloads?: boolean;
    readonly limit?: number;
  };
  readonly listContacts: {
    readonly containerId?: string;
    readonly limit?: number;
  };
}

/** Organizations, and the records the store keeps of sync. */
interface OrgFields {
  readonly getOrgReadModel: {
    readonly organizationId: string;
    readonly requesterUserId?: string;
  };
  readonly resolveDisplayIdentities: {
    readonly input: EngineResolveDisplayIdentitiesInput;
  };
  readonly getLocalPolicyHistoryPage: {
    readonly input: EngineLocalPolicyHistoryPageInput;
  };
  readonly listOrgSyncPauses: unknown;
  readonly setOrgSyncPause: {
    readonly organizationId: string;
    readonly paused: boolean;
    readonly resumeNonce?: string;
  };
  readonly listLocalIntents: EngineListLocalIntentsOptions;
  readonly listLocalSyncNotices: unknown;
  readonly listSecurityIncidents: { readonly limit?: number };
  readonly recordSecurityIncident: {
    readonly input: EngineRecordSecurityIncidentInput;
  };
  readonly getDeviceEnrollment: {
    readonly identityTrustDomain: string;
    readonly userId: string;
  };
  readonly listSliceRevisions: unknown;
}

/** Open documents. */
interface SessionFields {
  readonly openDocumentSession: {
    readonly params: Omit<EngineOpenDocumentSessionInput, "runtimePeerSeed">;
  };
  readonly applyDocumentSessionEdit: {
    readonly params: EngineApplyDocumentSessionEditInput;
  };
  readonly closeDocumentSession: {
    readonly localId: string;
    readonly discardUnsaved?: boolean;
  };
  readonly inspectDocumentHistory: {
    readonly params: EngineInspectDocumentHistoryInput;
  };
  readonly runIndexBackfillBatch: {
    readonly batchLimit?: number;
    readonly readOnly?: boolean;
    readonly afterDocumentLocalId?: string;
  };
}

export type CoLocatedRustEngineExtraRequest =
  | EngineRequestOf<DocumentFields>
  | EngineRequestOf<OrgFields>
  | EngineRequestOf<SessionFields>
  | CoLocatedRustGetSliceSnapshotRequest
  | CoLocatedRustEngineMutationRequest
  | CoLocatedRustEngineQueryRequest
  | CoLocatedRustEngineWorkflowRequest;

interface ExtraResultFields {
  readonly container: { readonly container: EngineWasmContainerSummary | null };
  readonly documentDeleted: { readonly result: EngineDeleteDocumentResult };
  readonly documentFilesChecked: {
    readonly files: ReadonlyArray<EngineCheckedDocumentFile>;
  };
  readonly documentContainerLinks: {
    readonly containerIds: ReadonlyArray<string>;
  };
  readonly documentHistory: {
    readonly updates: ReadonlyArray<EngineDocumentHistoryItem>;
  };
  readonly contacts: { readonly contacts: ReadonlyArray<EngineContactSummary> };
  readonly orgReadModel: { readonly readModel: EngineOrgReadModelResult };
  readonly displayIdentities: {
    readonly identities: EngineResolveDisplayIdentitiesResult;
  };
  readonly localPolicyHistoryPage: {
    readonly page: EngineLocalPolicyHistoryPage | null;
  };
  readonly orgSyncPauses: { readonly pauses: EngineOrgSyncPausesResult };
  readonly orgSyncPauseUpdated: {
    readonly organizationId: string;
    readonly paused: boolean;
    readonly pausedCount: number;
  };
  readonly localIntents: {
    readonly intents: ReadonlyArray<EngineLocalIntentSummary>;
  };
  readonly localSyncNotices: {
    readonly notices: ReadonlyArray<EngineLocalSyncNoticeSummary>;
  };
  readonly securityIncidents: {
    readonly incidents: ReadonlyArray<EngineSecurityIncidentSummary>;
  };
  readonly securityIncidentRecorded: {
    readonly incident: EngineSecurityIncidentSummary | null;
  };
  readonly deviceEnrollment: {
    readonly enrollment: EngineDeviceEnrollmentSummary | null;
  };
  readonly documentSessionSnapshot: {
    readonly snapshot: EngineDocumentSessionSnapshot;
  };
  readonly documentSessionClosed: {
    readonly result: EngineCloseDocumentSessionResult;
  };
  readonly documentHistoryInspected: {
    readonly result: EngineInspectDocumentHistoryResult;
  };
  readonly indexBackfillBatch: {
    readonly result: EngineIndexBackfillBatchResult;
  };
  readonly sliceRevisions: {
    readonly revisions: ReadonlyArray<EngineSliceRevisionEntry>;
  };
  readonly sliceSnapshot: { readonly snapshot: EngineSliceSnapshot };
}

export type CoLocatedRustEngineExtraResultPayload =
  | EngineResultOf<ExtraResultFields>
  | CoLocatedRustEngineMutationResultPayload
  | CoLocatedRustEngineQueryResultPayload
  | CoLocatedRustEngineWorkflowResultPayload;

export type DocumentCommand = EngineCommandOf<DocumentFields>;
export type OrgCommand =
  | EngineCommandOf<OrgFields>
  | WithoutRequestId<CoLocatedRustGetSliceSnapshotRequest>;
export type SessionCommand = EngineCommandOf<SessionFields>;
