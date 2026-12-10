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

export interface EngineWasmSyncStatus {
  readonly lifecycle: EngineWasmSyncLifecycle;
  readonly authenticated: boolean;
  readonly realtimeState: EngineWasmRealtimeState;
  readonly treeReady: boolean;
  readonly pendingHttpRequestId: number | null;
  readonly primaryAttention: string | null;
  readonly pendingDocumentSyncs: ReadonlyArray<EngineWasmPendingDocumentSync>;
  readonly pendingAttachmentSyncs: ReadonlyArray<EngineWasmPendingDocumentSync>;
  readonly lastWorkflowResult: Readonly<Record<string, unknown>> | null;
  readonly effects: ReadonlyArray<EngineWasmHostEffect>;
}

export interface EngineWasmSyncMethods {
  syncInit(config: EngineWasmSyncConfig): EngineWasmSyncStatus;
  syncSetSession(session: EngineWasmSyncSessionInput): EngineWasmSyncStatus;
  syncRequestCrawl(options?: {
    readonly parentId?: string;
    readonly containerId?: string;
  }): EngineWasmSyncStatus;
  syncRequestDocumentSync(
    localId: string,
    documentId: string,
  ): EngineWasmSyncStatus;
  syncRequestAttachmentSync(
    localId: string,
    documentId: string,
  ): EngineWasmSyncStatus;
  syncPullDocumentPage(
    frontier: EngineWasmPullDocumentPageInput,
  ): EngineWasmSyncStatus;
  syncFetchPurgeProof(
    documentId: string,
    checkpointManifestHash?: string,
  ): EngineWasmSyncStatus;
  syncQueryContainerProjections(
    containerIds: ReadonlyArray<string>,
    includeMetadataDocument?: boolean,
  ): EngineWasmSyncStatus;
  syncListDocumentAttachments(documentId: string): EngineWasmSyncStatus;
  syncStep(): EngineWasmSyncStatus;
  syncDeliverHttpResponse(
    requestId: number,
    response: EngineWasmSyncHttpResponse,
  ): EngineWasmSyncStatus;
  syncDeliverHttpError(
    requestId: number,
    message: string,
  ): EngineWasmSyncStatus;
  syncOnWsOpen(): EngineWasmSyncStatus;
  syncOnWsFrame(text: string): EngineWasmSyncStatus;
  syncOnWsClose(code?: number): EngineWasmSyncStatus;
  syncOnTimer(timerId: number): EngineWasmSyncStatus;
  syncLogout(): EngineWasmSyncStatus;
  syncStatus(): EngineWasmSyncStatus;
}
