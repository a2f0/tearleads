import type { DocumentSyncRequest } from "@tearleads/validators/request";
import type {
  AccessManifestBundleWireResponse,
  DocumentContentKeyBundleResponse,
  DocumentKekTargetsResponse,
  DocumentSyncResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import type { DocumentWriterProjectionAuthorization as WriterAuthorization } from "../../../keyingProjectionVerification";
import type { PersistedDocumentSyncState } from "../types";
import type { VoidedDocumentSyncUpdate } from "./documentUpdateVerdict";

export interface DecryptedDocumentSyncUpdate {
  /** The ops its writer signed it as depending on; the judge checks them. */
  dependencyVersionVector: string;
  id: string;
  partialEndVersionVector: string;
  partialStartVersionVector: string;
  updateData: Uint8Array;
}

export interface DocumentSyncPlan {
  contentKeyEpoch: number;
  documentId: string;
  documentKekTargets: DocumentKekTargetsResponse;
  documentManifest: AccessManifestBundleWireResponse;
  documentWriterAuthorization?: WriterAuthorization | undefined;
  expectedLinkSetManifestHash: string;
  expectedTargetHash: string;
  /** Client-local flag: read-only full-history verification mode. */
  historyVerification?: boolean | undefined;
  minLsn?: string | undefined;
  organizationId: string;
  request: DocumentSyncRequest;
  sourceContentKeyBundle: DocumentContentKeyBundleResponse;
}

export interface SyncRemoteDocumentResult {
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
  /**
   * Served updates this pass will never apply, in server order: each one's
   * payload is not its declared update, or it cannot join the history built
   * from every earlier served update. The pull continues past them.
   */
  voidedUpdates: readonly VoidedDocumentSyncUpdate[];
  writerProjection?: DocumentWriterProjectionResponse | undefined;
}
