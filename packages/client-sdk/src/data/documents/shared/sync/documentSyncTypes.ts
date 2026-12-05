import type {
  ContainerManifestRef,
  DocumentSyncRequest,
} from "@tearleads/validators/request";
import type {
  AccessManifestBundleWireResponse,
  DocumentContentKeyBundleResponse,
  DocumentKekTargetsResponse,
  DocumentPurgeProofResponse,
  DocumentSyncResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import type { ContainerRekeyApi } from "../../../containers/shared/types";
import type { DocumentWriterProjectionAuthorization as WriterAuthorization } from "../../../keyingProjectionVerification";
import type { DocumentDekLogApi } from "../documentDek";
import type {
  DocumentCreateAuthor,
  DocumentSyncRequestResultOptions,
  PersistedDocumentSyncState,
} from "../types";
import type { BaselineGroupRun } from "./baselineGroupMachine";
import type { OptionalDocumentBaselineSegmentFields } from "./baselineSegment";
import type { DocumentBaselineStageApi } from "./baselineStageApi";
import type {
  DocumentSyncImportVerdicts,
  VoidedDocumentSyncUpdate,
} from "./documentUpdateVerdict";
import type { DocumentSyncSubmitFailure } from "./syncSubmitFailure";

export interface DocumentSyncPreparedUpdate
  extends OptionalDocumentBaselineSegmentFields {
  ciphertextHash: string;
  contentRecordId?: string | undefined;
  /** The ops the update depends on, decoded from its bytes and signed. */
  dependencyVersionVector: string;
  encryptedData: string;
  id: string;
  metadataHash: string;
  partialEndVersionVector: string;
  partialStartVersionVector: string;
  plaintextHash: string;
  signedAt?: string | undefined;
}

export interface DocumentEncryptedPendingUpdate {
  contentRecordId: string;
  dependencyVersionVector: string;
  encryptedData: string;
  metadataHash: string;
  ciphertextHash: string;
  plaintextHash: string;
}

export interface DecryptedDocumentSyncUpdate {
  /** The rotation baseline the update is a segment of, if it is one. */
  baselineId?: string;
  /** The ops its writer signed it as depending on; the judge checks them. */
  dependencyVersionVector: string;
  id: string;
  partialEndVersionVector: string;
  partialStartVersionVector: string;
  updateData: Uint8Array;
}

export interface BuildDocumentSyncPlanInput {
  author: DocumentCreateAuthor;
  authorizingContainerPathRefs?: readonly (readonly ContainerManifestRef[])[];
  /**
   * The stage that holds the earlier segments of the rotation baseline whose
   * final segment leads `outgoingUpdates`.
   */
  baselineStageId?: string | undefined;
  containerRekeys?: DocumentSyncRequest["containerRekeys"];
  contentKeyBundle: DocumentContentKeyBundleResponse;
  documentId?: string | undefined;
  documentKekTargets: DocumentKekTargetsResponse;
  documentManifest: AccessManifestBundleWireResponse;
  historyMode?: "raw" | undefined;
  /**
   * True only when this sync opens a new content-key epoch (stale-bundle heal)
   * and must submit `signedBundle`, `predecessorBridge`, and `sealedKeyring`.
   * Ordinary same-epoch sync writes omit those write-once artifacts.
   */
  includeEpochOpeningArtifacts?: boolean | undefined;
  inlineRekeyCommitId?: string | undefined;
  localVersionVector: string | null;
  maxPageUpdates?: number | undefined;
  minLsn?: string | undefined;
  outgoingUpdates?: readonly DocumentSyncPreparedUpdate[] | undefined;
  /**
   * The last update a completed pull reached, sent only with the version it
   * was recorded with; see `processedCursor.ts`. A raw-history request or
   * one without a version vector omits it.
   */
  processedThroughUpdateId?: string | undefined;
  pullCursor?: string | undefined;
  signedAt?: string | undefined;
}

export interface DocumentSyncPlan {
  contentKeyEpoch: number;
  documentId: string;
  documentKekTargets: DocumentKekTargetsResponse;
  documentManifest: AccessManifestBundleWireResponse;
  documentWriterAuthorization?: WriterAuthorization | undefined;
  expectedLinkSetManifestHash: string;
  expectedTargetHash: string;
  minLsn?: string | undefined;
  organizationId: string;
  request: DocumentSyncRequest;
  sourceContentKeyBundle: DocumentContentKeyBundleResponse;
}

export interface MaterializedDocumentSyncPlan {
  contentKey: Uint8Array;
  /**
   * True when the plan carries a re-wrapped content-key bundle at the next
   * epoch to heal a stale bundle (a linked container's KEK rotated under it).
   * On submit success the caller must evict this document's cached writer
   * projection so later passes see the healed state instead of re-healing.
   */
  healedStaleContentKeyBundle: boolean;
  plan: DocumentSyncPlan;
  writerProjection: DocumentWriterProjectionResponse;
  /**
   * The update ids of the rotation baseline the plan carries, in segment
   * order. The baseline is built for the request and is no pending queue
   * row, so an acknowledged segment settles none.
   */
  rotationBaselineUpdateIds?: readonly string[];
  /**
   * The run of the staged baseline upload whose final segment the plan
   * carries. The request's answer settles that run alone: a later run of
   * the same upload is not moved by it.
   */
  baselineStageAttempt?: number;
}

/**
 * Judges a page's decrypted updates against the reader's document, normally
 * with `validateDocumentSyncUpdateImports`, which also checks each payload
 * against its signed span. A validator must return verdicts: the pass fails
 * when it returns anything else.
 */
export type IncomingDocumentSyncUpdateValidator = (
  result: Pick<SyncRemoteDocumentResult, "decryptedUpdates" | "response">,
) => DocumentSyncImportVerdicts | Promise<DocumentSyncImportVerdicts>;

export interface SyncRemoteDocumentResult {
  /**
   * The rotation baseline this page ended inside, when the pull follows it
   * whole: pass it to `readPullContinuation` so the pull's next page checks
   * the baseline's remaining segments against it.
   */
  baselineGroupRun: BaselineGroupRun | null;
  contentKey: Uint8Array;
  /** The served updates this pass accepted, in server order. */
  decryptedUpdates: DecryptedDocumentSyncUpdate[];
  /**
   * Pending updates whose persisted re-key bound is exhausted. Non-zero means
   * a terminal failure was just recorded for them — callers must not treat
   * the pass as clean and clear it.
   */
  exhaustedPendingUpdateCount: number;
  /**
   * True only when this bounded pass made durable progress but left pending
   * work. Headless hosts should refresh the queue and schedule another
   * pass. Terminal exhaustion reports false and uses the failure callback.
   */
  hasDeferredPendingUpdates: boolean;
  /**
   * The pull stopped at an update the Loro runtime failed on and has not
   * settled: the pass applied what came before it, records no cursor, and
   * does not pull again at once. A later pull judges it again.
   */
  hasHeldPull: boolean;
  /** Verified page progress was persisted, but remote pages remain. */
  hasIncompletePull: boolean;
  persistedState: PersistedDocumentSyncState;
  plan: DocumentSyncPlan;
  rekeyedPendingUpdateIds: readonly string[];
  response: DocumentSyncResponse;
  settledPendingUpdateIds: readonly string[];
  acceptedRecoveryBaseline: boolean;
  /**
   * Served updates this pass will never apply, in server order: each one's
   * payload is not its declared update, or it cannot join the history built
   * from every earlier served update. The pull continues past them.
   */
  voidedUpdates: readonly VoidedDocumentSyncUpdate[];
  writerProjection?: DocumentWriterProjectionResponse | undefined;
}

export interface DocumentSyncApi
  extends Partial<DocumentBaselineStageApi>,
    Partial<DocumentDekLogApi> {
  rekeyContainer: ContainerRekeyApi["rekeyContainer"];
  /**
   * Optional status-bearing rekey. Present on the real client; an adapter that
   * omits it still repairs, but a permanent refusal cannot then be told from a
   * transient one and is reported as a plain abandon.
   */
  rekeyContainerResult?: ContainerRekeyApi["rekeyContainerResult"];
  /**
   * Optional. A repair that must carry descendant rekeys reads each one's
   * projection; without this such a repair is refused and the pass abandons.
   */
  getContainerWriterProjection?: ContainerRekeyApi["getContainerWriterProjection"];
  clearWriterProjectionCaches?(): void;
  evictDocumentWriterProjection?(documentId: string): void;
  holdDocumentPullBatchSlot?(): () => void;
  getDocumentPurgeProof?(
    documentId: string,
    options?: {
      readonly documentCheckpointManifestHash?: string;
    },
    requestOptions?: DocumentSyncRequestResultOptions,
  ): Promise<DocumentPurgeProofResponse | null>;
  getDocumentWriterProjection(
    documentId: string,
  ): Promise<DocumentWriterProjectionResponse | null>;
  getDocumentWriterProjectionResult(
    documentId: string,
    options?: DocumentSyncRequestResultOptions | undefined,
  ): Promise<
    | {
        readonly data: DocumentWriterProjectionResponse;
        readonly ok: true;
      }
    | DocumentSyncSubmitFailure
  >;
  syncDocumentResult(
    documentId: string,
    input: DocumentSyncRequest,
    options?: DocumentSyncRequestResultOptions,
  ): Promise<
    | {
        readonly data: DocumentSyncResponse;
        readonly ok: true;
      }
    | DocumentSyncSubmitFailure
  >;
}
