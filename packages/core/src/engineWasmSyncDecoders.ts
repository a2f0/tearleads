import { decodeBase64, encodeBase64 } from "./engineWasmCodec";
import {
  asArray,
  asRecord,
  optStringOrNull,
  prop,
  reqBoolean,
  reqNumber,
  reqString,
} from "./engineWasmDecoders";
import { assertBoundedSyncHttpBody } from "./engineWasmState";
import type {
  EngineWasmHostEffect,
  EngineWasmPendingDocumentSync,
  EngineWasmRealtimeState,
  EngineWasmSyncHttpHeader,
  EngineWasmSyncLifecycle,
  EngineWasmSyncMethods,
  EngineWasmSyncStatus,
} from "./engineWasmSyncTypes";

function optNumberOrNull(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): number | null {
  const value = prop(obj, key);
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(
      `Invalid engine-wasm ${label}: '${key}' must be number or null`,
    );
  }
  return value;
}

function decodeHeaders(
  raw: unknown,
  label: string,
): ReadonlyArray<EngineWasmSyncHttpHeader> {
  return asArray(raw, label).map((entry) => {
    const rec = asRecord(entry, label);
    return {
      name: reqString(rec, "name", label),
      value: reqString(rec, "value", label),
    };
  });
}

function decodeHttpMethod(
  raw: string,
): "GET" | "POST" | "PUT" | "PATCH" | "DELETE" {
  switch (raw) {
    case "GET":
    case "POST":
    case "PUT":
    case "PATCH":
    case "DELETE":
      return raw;
    default:
      throw new Error(`Invalid engine-wasm sendHttp method: ${raw}`);
  }
}

function decodeHostEffect(entry: unknown): EngineWasmHostEffect {
  const rec = asRecord(entry, "hostEffect");
  const kind = reqString(rec, "type", "hostEffect");
  switch (kind) {
    case "sendHttp": {
      const bodyB64 = optStringOrNull(rec, "bodyBase64", "sendHttp");
      return {
        body: bodyB64 === null ? null : decodeBase64(bodyB64),
        headers: decodeHeaders(prop(rec, "headers"), "sendHttp.headers"),
        method: decodeHttpMethod(reqString(rec, "method", "sendHttp")),
        requestId: reqNumber(rec, "requestId", "sendHttp"),
        type: "sendHttp",
        url: reqString(rec, "url", "sendHttp"),
      };
    }
    case "connectWebSocket":
      return {
        type: "connectWebSocket",
        url: reqString(rec, "url", "connectWebSocket"),
      };
    case "sendWebSocket": {
      const text = optStringOrNull(rec, "text", "sendWebSocket");
      const b64 = optStringOrNull(rec, "bytesBase64", "sendWebSocket");
      return {
        bytes: b64 === null ? null : decodeBase64(b64),
        text,
        type: "sendWebSocket",
      };
    }
    case "closeWebSocket":
      return {
        code: optNumberOrNull(rec, "code", "closeWebSocket"),
        reason: optStringOrNull(rec, "reason", "closeWebSocket"),
        type: "closeWebSocket",
      };
    case "scheduleTimer":
      return {
        delayMs: reqNumber(rec, "delayMs", "scheduleTimer"),
        timerId: reqNumber(rec, "timerId", "scheduleTimer"),
        type: "scheduleTimer",
      };
    case "cancelTimer":
      return {
        timerId: reqNumber(rec, "timerId", "cancelTimer"),
        type: "cancelTimer",
      };
    case "invalidateSlices":
      return {
        sliceKeys: asArray(prop(rec, "sliceKeys"), "invalidateSlices").map(
          (item) => {
            if (typeof item !== "string") {
              throw new Error(
                "Invalid engine-wasm invalidateSlices: expected string",
              );
            }
            return item;
          },
        ),
        type: "invalidateSlices",
      };
    default:
      throw new Error(`Unknown engine-wasm host effect type: ${kind}`);
  }
}

function decodeLifecycle(raw: string): EngineWasmSyncLifecycle {
  if (raw === "active" || raw === "logged_out") {
    return raw;
  }
  throw new Error(`Invalid engine-wasm sync lifecycle: ${raw}`);
}

function decodeRealtimeState(raw: string): EngineWasmRealtimeState {
  switch (raw) {
    case "disconnected":
    case "connecting":
    case "awaiting_tree":
    case "declaring_initial":
    case "acknowledged":
    case "closed":
      return raw;
    default:
      throw new Error(`Invalid engine-wasm realtime state: ${raw}`);
  }
}

function decodePendingSyncList(
  raw: unknown,
  label: string,
): ReadonlyArray<EngineWasmPendingDocumentSync> {
  return asArray(raw, label).map((entry) => {
    const rec = asRecord(entry, label);
    return {
      documentId: reqString(rec, "documentId", label),
      localId: reqString(rec, "localId", label),
    };
  });
}

function decodeSyncStatus(obj: Record<string, unknown>): EngineWasmSyncStatus {
  const rawWorkflow = prop(obj, "lastWorkflowResult");
  return {
    authenticated: reqBoolean(obj, "authenticated", "syncStatus"),
    effects: asArray(prop(obj, "effects"), "syncStatus.effects").map(
      decodeHostEffect,
    ),
    lastWorkflowResult:
      rawWorkflow === null || rawWorkflow === undefined
        ? null
        : asRecord(rawWorkflow, "syncStatus.lastWorkflowResult"),
    lifecycle: decodeLifecycle(reqString(obj, "lifecycle", "syncStatus")),
    pendingAttachmentSyncs: decodePendingSyncList(
      prop(obj, "pendingAttachmentSyncs"),
      "syncStatus.pendingAttachmentSyncs",
    ),
    pendingDocumentSyncs: decodePendingSyncList(
      prop(obj, "pendingDocumentSyncs"),
      "syncStatus.pendingDocumentSyncs",
    ),
    pendingHttpRequestId: optNumberOrNull(
      obj,
      "pendingHttpRequestId",
      "syncStatus",
    ),
    primaryAttention: optStringOrNull(obj, "primaryAttention", "syncStatus"),
    realtimeState: decodeRealtimeState(
      reqString(obj, "realtimeState", "syncStatus"),
    ),
    treeReady: reqBoolean(obj, "treeReady", "syncStatus"),
  };
}

export function createEngineWasmSyncMethods(
  callJson: (
    method: string,
    params: Record<string, unknown>,
  ) => Record<string, unknown>,
): EngineWasmSyncMethods {
  return {
    syncDeliverHttpError(requestId, message) {
      return decodeSyncStatus(
        callJson("syncDeliverHttpError", { message, requestId }),
      );
    },
    syncDeliverHttpResponse(requestId, response) {
      assertBoundedSyncHttpBody(response.body);
      return decodeSyncStatus(
        callJson("syncDeliverHttpResponse", {
          bodyBase64: encodeBase64(response.body),
          headers: response.headers,
          requestId,
          status: response.status,
        }),
      );
    },
    syncFetchPurgeProof(documentId, checkpointManifestHash) {
      return decodeSyncStatus(
        callJson("syncFetchPurgeProof", {
          documentId,
          ...(checkpointManifestHash !== undefined
            ? { checkpointManifestHash }
            : {}),
        }),
      );
    },
    syncInit(config) {
      return decodeSyncStatus(callJson("syncInit", { ...config }));
    },
    syncListDocumentAttachments(documentId) {
      return decodeSyncStatus(
        callJson("syncListDocumentAttachments", { documentId }),
      );
    },
    syncLogout() {
      return decodeSyncStatus(callJson("syncLogout", {}));
    },
    syncOnTimer(timerId) {
      return decodeSyncStatus(callJson("syncOnTimer", { timerId }));
    },
    syncOnWsClose(code) {
      return decodeSyncStatus(
        callJson("syncOnWsClose", code !== undefined ? { code } : {}),
      );
    },
    syncOnWsFrame(text) {
      return decodeSyncStatus(callJson("syncOnWsFrame", { text }));
    },
    syncOnWsOpen() {
      return decodeSyncStatus(callJson("syncOnWsOpen", {}));
    },
    syncPullDocumentPage(frontier) {
      return decodeSyncStatus(
        callJson("syncPullDocumentPage", { ...frontier }),
      );
    },
    syncQueryContainerProjections(containerIds, includeMetadataDocument) {
      return decodeSyncStatus(
        callJson("syncQueryContainerProjections", {
          containerIds: [...containerIds],
          ...(includeMetadataDocument !== undefined
            ? { includeMetadataDocument }
            : {}),
        }),
      );
    },
    syncRequestAttachmentSync(localId, documentId) {
      return decodeSyncStatus(
        callJson("syncRequestAttachmentSync", { documentId, localId }),
      );
    },
    syncRequestCrawl(options) {
      return decodeSyncStatus(
        callJson("syncRequestCrawl", options ? { ...options } : {}),
      );
    },
    syncRequestDocumentSync(localId, documentId) {
      return decodeSyncStatus(
        callJson("syncRequestDocumentSync", { documentId, localId }),
      );
    },
    syncSetSession(session) {
      return decodeSyncStatus(callJson("syncSetSession", { ...session }));
    },
    syncStatus() {
      return decodeSyncStatus(callJson("syncStatus", {}));
    },
    syncStep() {
      return decodeSyncStatus(callJson("syncStep", {}));
    },
  };
}
