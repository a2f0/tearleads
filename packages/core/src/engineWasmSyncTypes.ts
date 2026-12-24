import type { EngineRemoteOrgWorkflowInput } from "./engineRemoteOrgWorkflowTypes";
import type {
  EngineRemoteAuthorInput,
  EngineRemoteAuthWorkflowInput,
  EngineRemoteContainerMutationInput,
  EngineRemoteRootAdminInput,
} from "./engineRemoteWorkflowTypes";
import type { EngineWasmRemoteWorkflowKind } from "./engineWorkflowTypes";

export type { EngineWasmRemoteWorkflowKind } from "./engineWorkflowTypes";

export interface EngineWasmSyncConfig {
  readonly apiOrigin: string;
  readonly appKind?: string;
  readonly userId: string;
  readonly deviceId: string;
}

export interface EngineWasmSyncLoginWsTicket {
  readonly ticket: string;
  readonly issuedAtMs: number;
}

export interface EngineWasmSyncSessionInput {
  readonly userId: string;
  readonly token: string;
  readonly issuedAtMs: number;
  readonly loginWsTicket?: EngineWasmSyncLoginWsTicket;
}

export interface EngineWasmSyncCredentialsInput {
  readonly author: EngineRemoteAuthorInput;
  readonly callerKeys?: {
    readonly userSecretKeysByFingerprint?: Readonly<Record<string, string>>;
    readonly groupSecretKeysByEpochId?: Readonly<Record<string, string>>;
  };
  readonly userTargets?: ReadonlyArray<{
    readonly userId: string;
    readonly userDeviceStateHash: string;
    readonly userKeyEpoch: number;
    readonly publicKeyBase64: string;
    readonly keyFingerprint: string;
  }>;
  readonly groupPolicies?: ReadonlyArray<{
    readonly principalId: string;
    readonly version: number;
    readonly keyEpoch: number;
    readonly stateHash: string;
    readonly keyFingerprint: string;
    readonly encapsulationPublicKeyBase64: string;
    readonly memberUserIds: ReadonlyArray<string>;
    readonly historicalHeads?: ReadonlyArray<{
      readonly version: number;
      readonly keyEpoch: number;
      readonly stateHash: string;
      readonly keyFingerprint: string;
      readonly memberUserIds: ReadonlyArray<string>;
    }>;
  }>;
  readonly signerPublicKeys?: ReadonlyArray<{
    readonly userId: string;
    readonly deviceId: string;
    readonly keyFingerprint: string;
    readonly publicKeyBase64: string;
  }>;
  readonly knownKeks?: Readonly<Record<string, string>>;
  /** Leaves the credentials alone that are installed already. */
  readonly onlyIfMissing?: boolean;
  readonly runtimePeerSeed?: string;
}

export interface EngineWasmSyncHttpHeader {
  readonly name: string;
  readonly value: string;
}

export interface EngineWasmSyncHttpResponse {
  readonly status: number;
  readonly headers: ReadonlyArray<EngineWasmSyncHttpHeader>;
  readonly body: Uint8Array;
}

export type EngineWasmHostEffect =
  | {
      readonly type: "sendHttp";
      readonly requestId: number;
      readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
      readonly url: string;
      readonly headers: ReadonlyArray<EngineWasmSyncHttpHeader>;
      readonly body: Uint8Array | null;
    }
  | {
      readonly type: "connectWebSocket";
      readonly url: string;
    }
  | {
      readonly type: "sendWebSocket";
      readonly text: string | null;
      readonly bytes: Uint8Array | null;
    }
  | {
      readonly type: "closeWebSocket";
      readonly code: number | null;
      readonly reason: string | null;
    }
  | {
      readonly type: "scheduleTimer";
      readonly timerId: number;
      readonly delayMs: number;
    }
  | {
      readonly type: "cancelTimer";
      readonly timerId: number;
    }
  | {
      readonly type: "invalidateSlices";
      readonly sliceKeys: ReadonlyArray<string>;
    };

export type EngineWasmSyncLifecycle = "active" | "logged_out";

export type EngineWasmRealtimeState =
  | "disconnected"
  | "connecting"
  | "awaiting_tree"
  | "declaring_initial"
  | "acknowledged"
  | "closed";

export interface EngineWasmPendingDocumentSync {
  readonly localId: string;
  readonly documentId: string;
}

export interface EngineWasmPullDocumentPageInput {
  readonly documentId: string;
  readonly contentKeyEpoch: number;
  readonly expectedLinkSetManifestHash: string;
  readonly expectedTargetHash: string;
  readonly localVersionVector?: string;
  readonly maxPageUpdates?: number;
  readonly minLsn?: string;
  readonly processedThroughUpdateId?: string;
  readonly pullCursor?: string;
}

export interface EngineWasmPullPageSummary {
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  readonly throughUpdateCount: number;
  readonly throughUpdateId: string | null;
}

export interface EngineWasmDocumentPullResponse {
  readonly documentId: string;
  readonly acceptedOutgoingUpdateIds: ReadonlyArray<string>;
  readonly commitLsn: string | null;
  readonly commitLsnTracked: boolean;
  readonly contentKeyBundles: ReadonlyArray<unknown>;
  readonly pullPage: EngineWasmPullPageSummary;
  readonly updates: ReadonlyArray<Readonly<Record<string, unknown>>>;
}

export interface EngineWasmProjectionFailure {
  readonly status: number;
  readonly code: string;
  readonly error: string;
}

export type EngineWasmContainerProjectionItem =
  | {
      readonly kind: "projection";
      readonly containerId: string;
      readonly projection: Readonly<Record<string, unknown>>;
      readonly metadataDocument: Readonly<Record<string, unknown>> | null;
      readonly metadataDocumentFailure: EngineWasmProjectionFailure | null;
    }
  | {
      readonly kind: "failure";
      readonly containerId: string;
      readonly failure: EngineWasmProjectionFailure;
    };

export type EngineWasmSyncWorkflowResult =
  | {
      readonly kind: "documentPullPage";
      readonly requestId: number;
      readonly ok: true;
      readonly response: EngineWasmDocumentPullResponse;
    }
  | {
      readonly kind: "documentPullPage";
      readonly requestId: number;
      readonly ok: false;
      readonly error: string;
    }
  | {
      readonly kind: "purgeProofFetch";
      readonly requestId: number;
      readonly ok: true;
      readonly documentId: string;
      readonly proof: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "purgeProofFetch";
      readonly requestId: number;
      readonly ok: false;
      readonly documentId: string;
      readonly error: string;
    }
  | {
      readonly kind: "containerProjectionsQuery";
      readonly requestId: number;
      readonly ok: true;
      readonly results: ReadonlyArray<EngineWasmContainerProjectionItem>;
    }
  | {
      readonly kind: "containerProjectionsQuery";
      readonly requestId: number;
      readonly ok: false;
      readonly error: string;
    }
  | {
      readonly kind: "documentAttachmentsList";
      readonly requestId: number;
      readonly ok: true;
      readonly documentId: string;
      readonly attachments: ReadonlyArray<Readonly<Record<string, unknown>>>;
    }
  | {
      readonly kind: "documentAttachmentsList";
      readonly requestId: number;
      readonly ok: false;
      readonly documentId: string;
      readonly error: string;
    }
  | {
      readonly kind: EngineWasmRemoteWorkflowKind;
      readonly operation: string;
      readonly requestId: number | null;
      readonly ok: true;
      readonly data: Readonly<Record<string, unknown>>;
      /**
       * `true` when secret fields (`secret`, `otpauthUri`, `recoveryCodes`,
       * `deviceToken`, etc.) were stripped from broadcast status and stashed for
       * one-shot retrieval via `takeRemoteWorkflowResult(requestId)`.
       */
      readonly sensitiveResultAvailable?: boolean;
    }
  | {
      readonly kind: EngineWasmRemoteWorkflowKind;
      readonly operation: string;
      readonly requestId: number | null;
      readonly ok: false;
      readonly error: string;
      readonly status?: number | null;
      readonly errorCode?: string | null;
      /**
       * Present on replay-divergence errors (`replay_diverged` /
       * `replay_diverged_outcome_unknown`). `true` when a mutating HTTP request
       * had already returned `2xx` or an ambiguous non-`4xx` outcome before
       * local state diverged, so the server may have committed the mutation.
       */
      readonly serverMayHaveCommitted?: boolean;
    };

export interface EngineWasmRefreshRootLaneOptions {
  readonly confirmRootChildListing?: boolean;
  readonly includeActiveRootChildLane?: boolean;
  readonly organizationId?: string;
}

export interface EngineWasmOrganizationMembership {
  readonly organizationId: string;
  readonly isPersonalOrganizationOwner: boolean;
  readonly syncPaused: boolean;
  readonly leaveRequestedAt: string | null;
}

/**
 * Whether the API still accepts the engine's session. While it is `renewing`
 * the engine is replacing a refused session and a host must not sign in;
 * `sign_in_required` means that the engine needs the host to.
 */
export type EngineWasmSessionStanding =
  | "renewing"
  | "sign_in_required"
  | "usable";

export interface EngineWasmSyncStatus {
  readonly lifecycle: EngineWasmSyncLifecycle;
  readonly authenticated: boolean;
  readonly credentialsInstalled: boolean;
  readonly realtimeState: EngineWasmRealtimeState;
  readonly treeReady: boolean;
  readonly rootListingConfirmed?: boolean;
  readonly rootListingConfirmedGeneration?: number;
  readonly rootListingConfirmedAt?: string | null;
  readonly rootRefreshInProgress?: boolean;
  readonly discoveryHttpInFlight?: boolean;
  /** Latest error text of each sync lane and realtime step failing now. */
  readonly lastLaneErrors?: Readonly<Record<string, string>>;
  readonly organizationMembershipsRevision?: string | null;
  readonly organizationMemberships?: ReadonlyArray<EngineWasmOrganizationMembership>;
  /** First HTTP request in flight; `activeHttpRequestIds` has them all. */
  readonly pendingHttpRequestId: number | null;
  /** Every HTTP request in flight, background and foreground, oldest first. */
  readonly activeHttpRequestIds?: ReadonlyArray<number>;
  /**
   * Every workflow in flight that a foreground caller waits for, by the ID its
   * result carries. The ID stays the same across the workflow's requests.
   */
  readonly activeForegroundWorkflowIds?: ReadonlyArray<number>;
  /** Whether a foreground read could start now. */
  readonly canStartForegroundConcurrent?: boolean;
  /** Whether a workflow that must run alone could start now. */
  readonly canStartExclusive?: boolean;
  readonly primaryAttention: string | null;
  readonly pendingDocumentSyncs: ReadonlyArray<EngineWasmPendingDocumentSync>;
  readonly pendingAttachmentSyncs: ReadonlyArray<EngineWasmPendingDocumentSync>;
  readonly lastWorkflowResult: EngineWasmSyncWorkflowResult | null;
  /**
   * Results of every workflow that going offline or signing out cancelled in
   * this turn. `lastWorkflowResult` repeats the first, unless the command that
   * cancelled them was itself a workflow.
   */
  readonly cancelledWorkflowResults?: ReadonlyArray<EngineWasmSyncWorkflowResult>;
  readonly effects: ReadonlyArray<EngineWasmHostEffect>;
  /**
   * Set after the engine replaced a refused session by itself. Collect the new
   * session with `takeRemoteWorkflowResult`, passing the replaced token as the
   * claim token.
   */
  readonly renewedSessionWorkflowId?: number | null;
  readonly sessionStanding?: EngineWasmSessionStanding;
}

export interface EngineWasmSyncLogoutOptions {
  readonly revokeSession?: boolean;
}

/**
 * Network workflows are refused with `[sync_http_busy]` when they cannot start
 * yet, and callers try again.
 *
 * - A **local** workflow sends nothing and runs at once, whatever is in flight.
 * - A **read** runs beside background sync and other reads, up to four at once.
 *   It waits for a workflow that runs alone, for a session renewal if it sends
 *   the session, and for another read of the same organization's read model. A
 *   read that can answer from verified local state does not wait at all.
 * - Every other workflow runs **alone**. A refusal holds new work back for two
 *   seconds, so a caller that keeps trying gets the next turn.
 * - Signing out waits for nothing and cancels the rest.
 *
 * `workflow-policies.json` in the `tearleads-engine-wasm` crate lists the policy
 * of every operation.
 */
export interface EngineWasmSyncMethods {
  syncInit(config: EngineWasmSyncConfig): EngineWasmSyncStatus;
  syncSetSession(session: EngineWasmSyncSessionInput): EngineWasmSyncStatus;
  syncInstallCredentials(
    credentials: EngineWasmSyncCredentialsInput,
  ): EngineWasmSyncStatus;
  syncRequestCrawl(options?: {
    readonly parentId?: string;
    readonly containerId?: string;
    /**
     * When `true` on a global crawl (neither `parentId` nor `containerId` set),
     * clears all lane, WebSocket, and due session-renewal backoffs for an
     * explicit user retry. Ignored on targeted crawls.
     */
    readonly resetBackoff?: boolean;
    /** The item whose refused folder move is sent once more. */
    readonly retryItemId?: string;
  }): EngineWasmSyncStatus;
  /**
   * Requests a root parent-lane refresh and tracks settlement via
   * `rootListingConfirmed` / `rootListingConfirmedGeneration` so system
   * container bootstrap (`#3946`) can deterministically observe remote slots.
   */
  syncRefreshRootLane(
    options?: EngineWasmRefreshRootLaneOptions,
  ): EngineWasmSyncStatus;
  syncRequestDocumentSync(
    localId: string,
    documentId: string,
    ifNeeded?: boolean,
  ): EngineWasmSyncStatus;
  syncRequestAttachmentSync(
    localId: string,
    documentId: string,
  ): EngineWasmSyncStatus;
  /**
   * Has sync read the names of an organization's groups, and again whenever one
   * changes. The host asks for it once it shows them.
   */
  syncWantGroupNames(organizationId: string): EngineWasmSyncStatus;
  /** Reads one page of a document's updates. */
  syncPullDocumentPage(
    frontier: EngineWasmPullDocumentPageInput,
  ): EngineWasmSyncStatus;
  /** Reads a document's purge proof. */
  syncFetchPurgeProof(
    documentId: string,
    checkpointManifestHash?: string,
  ): EngineWasmSyncStatus;
  /** Reads container writer projections. */
  syncQueryContainerProjections(
    containerIds: ReadonlyArray<string>,
    includeMetadataDocument?: boolean,
    bypassCache?: boolean,
  ): EngineWasmSyncStatus;
  /** Reads the server's list of a document's attachments. */
  syncListDocumentAttachments(documentId: string): EngineWasmSyncStatus;
  /**
   * Runs a container mutation (`create`/`share`/`move`/`rekey`/`revoke`), checks
   * a document's history, or recovers its detached attachments.
   */
  remoteContainerMutation(
    input: EngineRemoteContainerMutationInput,
  ): EngineWasmSyncStatus;
  /** Runs an auth, device, pairing, 2FA, or sessions workflow. */
  remoteAuthWorkflow(
    input: EngineRemoteAuthWorkflowInput,
  ): EngineWasmSyncStatus;
  /** Runs an organization workflow. */
  remoteOrgWorkflow(input: EngineRemoteOrgWorkflowInput): EngineWasmSyncStatus;
  /** Runs a fail-closed `/root/*` operator endpoint. */
  remoteRootAdmin(input: EngineRemoteRootAdminInput): EngineWasmSyncStatus;
  syncStep(): EngineWasmSyncStatus;
  syncDeliverHttpResponse(
    requestId: number,
    response: EngineWasmSyncHttpResponse,
  ): EngineWasmSyncStatus;
  /**
   * Reports that a request ended without a usable response. The engine retries
   * a transport failure quietly; set `responseRejected` when a response did
   * arrive but the host refused it (over its size limit), which needs attention
   * because every retry would end the same way.
   */
  syncDeliverHttpError(
    requestId: number,
    message: string,
    responseRejected?: boolean,
  ): EngineWasmSyncStatus;
  syncOnWsOpen(): EngineWasmSyncStatus;
  syncOnWsFrame(text: string): EngineWasmSyncStatus;
  syncOnWsClose(code?: number): EngineWasmSyncStatus;
  syncOnTimer(timerId: number): EngineWasmSyncStatus;
  syncLogout(options?: EngineWasmSyncLogoutOptions): EngineWasmSyncStatus;
  syncSetOnline(online: boolean): EngineWasmSyncStatus;
  syncStatus(): EngineWasmSyncStatus;
}
