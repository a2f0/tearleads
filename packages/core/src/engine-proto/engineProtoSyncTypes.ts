import { isRecord } from "../engine-wasm/engineWasmCodec";
import type {
  EngineWasmHostEffect,
  EngineWasmRealtimeState,
  EngineWasmRemoteWorkflowKind,
  EngineWasmSessionStanding,
  EngineWasmSyncLifecycle,
  EngineWasmSyncStatus,
  EngineWasmSyncWorkflowResult,
  EngineWasmTransparencyFreshnessStatus,
} from "../engine-wasm/engineWasmSyncTypes";
import {
  type HostEffect,
  RealtimeState,
  RemoteWorkflowKind,
  type RemoteWorkflowResult,
  SessionStanding,
  SyncHttpMethod,
  SyncLifecycle,
  type SyncStatus,
  type SyncWorkflowResult,
  TransparencyFreshnessStatus,
} from "../generated/tearleads/engine/v1/sync_types_pb";

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Invalid engine ${label}: expected object`);
  }
  return value;
}

export function mapSyncLifecycle(
  value: SyncLifecycle,
): EngineWasmSyncLifecycle {
  switch (value) {
    case SyncLifecycle.ACTIVE:
      return "active";
    case SyncLifecycle.LOGGED_OUT:
      return "logged_out";
    default:
      throw new Error(`Invalid proto sync lifecycle: ${String(value)}`);
  }
}

export function mapRealtimeState(
  value: RealtimeState,
): EngineWasmRealtimeState {
  switch (value) {
    case RealtimeState.DISCONNECTED:
      return "disconnected";
    case RealtimeState.CONNECTING:
      return "connecting";
    case RealtimeState.AWAITING_TREE:
      return "awaiting_tree";
    case RealtimeState.DECLARING_INITIAL:
      return "declaring_initial";
    case RealtimeState.ACKNOWLEDGED:
      return "acknowledged";
    case RealtimeState.CLOSED:
      return "closed";
    default:
      throw new Error(`Invalid proto realtime state: ${String(value)}`);
  }
}

const SESSION_STANDINGS = new Map<SessionStanding, EngineWasmSessionStanding>([
  [SessionStanding.USABLE, "usable"],
  [SessionStanding.RENEWING, "renewing"],
  [SessionStanding.SIGN_IN_REQUIRED, "sign_in_required"],
]);

function mapSessionStanding(value: SessionStanding): EngineWasmSessionStanding {
  const standing = SESSION_STANDINGS.get(value);
  if (!standing) {
    throw new Error(`Invalid proto session standing: ${String(value)}`);
  }
  return standing;
}

function mapSyncHttpMethod(
  value: SyncHttpMethod,
): "GET" | "POST" | "PUT" | "PATCH" | "DELETE" {
  switch (value) {
    case SyncHttpMethod.GET:
      return "GET";
    case SyncHttpMethod.POST:
      return "POST";
    case SyncHttpMethod.PUT:
      return "PUT";
    case SyncHttpMethod.PATCH:
      return "PATCH";
    case SyncHttpMethod.DELETE:
      return "DELETE";
    default:
      throw new Error(`Invalid proto sync HTTP method: ${String(value)}`);
  }
}

export function mapRemoteWorkflowKind(
  value: RemoteWorkflowKind,
): EngineWasmRemoteWorkflowKind {
  switch (value) {
    case RemoteWorkflowKind.REMOTE_CONTAINER_MUTATION:
      return "remoteContainerMutation";
    case RemoteWorkflowKind.REMOTE_AUTH_WORKFLOW:
      return "remoteAuthWorkflow";
    case RemoteWorkflowKind.REMOTE_ORG_WORKFLOW:
      return "remoteOrgWorkflow";
    case RemoteWorkflowKind.REMOTE_ROOT_ADMIN:
      return "remoteRootAdmin";
    case RemoteWorkflowKind.CONTAINER_DELETE_PURGE:
      return "containerDeletePurge";
    default:
      throw new Error(`Invalid proto remote workflow kind: ${String(value)}`);
  }
}

export function parseJsonRecord(
  raw: string,
  label: string,
): Readonly<Record<string, unknown>> {
  return asRecord(JSON.parse(raw), label);
}

function mapHostEffect(eff: HostEffect): EngineWasmHostEffect {
  switch (eff.effect.case) {
    case "sendHttp": {
      const v = eff.effect.value;
      return {
        body: v.body ?? null,
        headers: v.headers.map((h) => ({ name: h.name, value: h.value })),
        method: mapSyncHttpMethod(v.method),
        requestId: Number(v.requestId),
        type: "sendHttp",
        url: v.url,
      };
    }
    case "connectWebSocket":
      return {
        type: "connectWebSocket",
        url: eff.effect.value.url,
      };
    case "sendWebSocket": {
      const frame = eff.effect.value.frame;
      return {
        bytes: frame.case === "binary" ? frame.value : null,
        text: frame.case === "text" ? frame.value : null,
        type: "sendWebSocket",
      };
    }
    case "closeWebSocket":
      return {
        code: eff.effect.value.code ?? null,
        reason: eff.effect.value.reason ?? null,
        type: "closeWebSocket",
      };
    case "scheduleTimer":
      return {
        delayMs: Number(eff.effect.value.delayMs),
        timerId: Number(eff.effect.value.timerId),
        type: "scheduleTimer",
      };
    case "cancelTimer":
      return {
        timerId: Number(eff.effect.value.timerId),
        type: "cancelTimer",
      };
    case "invalidateSlices":
      return {
        sliceKeys: [...eff.effect.value.sliceKeys],
        type: "invalidateSlices",
      };
    default:
      throw new Error("Missing proto host effect variant");
  }
}

function mapRemoteWorkflowResult(
  res: RemoteWorkflowResult,
): EngineWasmSyncWorkflowResult {
  const kind = mapRemoteWorkflowKind(res.kind);
  const requestId = res.requestId !== undefined ? Number(res.requestId) : null;
  if (res.ok) {
    if (res.dataJson === undefined) {
      throw new Error(`Missing dataJson in successful proto ${kind} result`);
    }
    return {
      data: parseJsonRecord(res.dataJson, `${kind}.data`),
      kind,
      ok: true,
      operation: res.operation,
      requestId,
      ...(res.sensitiveResultAvailable === true
        ? { sensitiveResultAvailable: true }
        : {}),
    };
  }
  return {
    error: res.error ?? "remote workflow failed",
    ...(res.errorCode !== undefined ? { errorCode: res.errorCode } : {}),
    kind,
    ok: false,
    operation: res.operation,
    requestId,
    ...(res.serverMayHaveCommitted !== undefined
      ? { serverMayHaveCommitted: res.serverMayHaveCommitted }
      : {}),
    ...(res.status !== undefined ? { status: res.status } : {}),
  };
}

function mapSyncWorkflowResult(
  wf: SyncWorkflowResult,
): EngineWasmSyncWorkflowResult {
  switch (wf.result.case) {
    case "remoteWorkflow":
      return mapRemoteWorkflowResult(wf.result.value);
    default:
      throw new Error("Missing proto sync workflow result variant");
  }
}

const TRANSPARENCY_FRESHNESS_STATUSES = new Map<
  TransparencyFreshnessStatus,
  EngineWasmTransparencyFreshnessStatus
>([
  [TransparencyFreshnessStatus.DISABLED, "disabled"],
  [TransparencyFreshnessStatus.VERIFIED, "verified"],
  [TransparencyFreshnessStatus.DEGRADED, "degraded"],
  [TransparencyFreshnessStatus.EXPIRED, "expired"],
]);

function mapTransparencyFreshnessStatus(
  value: TransparencyFreshnessStatus,
): EngineWasmTransparencyFreshnessStatus {
  return TRANSPARENCY_FRESHNESS_STATUSES.get(value) ?? "disabled";
}

/**
 * Converts a generated `tearleads.engine.v1.SyncStatus` Protobuf message into
 * the public `EngineWasmSyncStatus` shape with raw binary `HostEffect` bytes.
 */
export function mapProtoSyncStatus(status: SyncStatus): EngineWasmSyncStatus {
  return {
    activeForegroundWorkflowIds: status.activeForegroundWorkflowIds.map(Number),
    activeHttpRequestIds: status.activeHttpRequestIds.map(Number),
    authenticated: status.authenticated,
    cancelledWorkflowResults: status.cancelledWorkflowResults.map(
      mapSyncWorkflowResult,
    ),
    canStartExclusive: status.canStartExclusive,
    canStartForegroundConcurrent: status.canStartForegroundConcurrent,
    credentialsInstalled: status.credentialsInstalled,
    discoveryHttpInFlight: status.discoveryHttpInFlight,
    effects: status.effects.map(mapHostEffect),
    lastLaneErrors: { ...status.lastLaneErrors },
    lastWorkflowResult: status.lastWorkflowResult
      ? mapSyncWorkflowResult(status.lastWorkflowResult)
      : null,
    lifecycle: mapSyncLifecycle(status.lifecycle),
    organizationMemberships: status.organizationMemberships.map((m) => ({
      isPersonalOrganizationOwner: m.isPersonalOrganizationOwner,
      leaveRequestedAt: m.leaveRequestedAt ?? null,
      organizationId: m.organizationId,
      syncPaused: m.syncPaused,
    })),
    organizationMembershipsRevision:
      status.organizationMembershipsRevision ?? null,
    pendingAttachmentSyncs: status.pendingAttachmentSyncs.map((entry) => ({
      documentId: entry.documentId,
      localId: entry.localId,
    })),
    pendingDocumentSyncs: status.pendingDocumentSyncs.map((entry) => ({
      documentId: entry.documentId,
      localId: entry.localId,
    })),
    pendingHttpRequestId:
      status.pendingHttpRequestId !== undefined
        ? Number(status.pendingHttpRequestId)
        : null,
    primaryAttention: status.primaryAttention ?? null,
    realtimeState: mapRealtimeState(status.realtimeState),
    renewedSessionWorkflowId:
      status.renewedSessionWorkflowId !== undefined
        ? Number(status.renewedSessionWorkflowId)
        : null,
    rootListingConfirmed: status.rootListingConfirmed,
    rootListingConfirmedAt: status.rootListingConfirmedAt ?? null,
    rootListingConfirmedGeneration: Number(
      status.rootListingConfirmedGeneration,
    ),
    rootRefreshInProgress: status.rootRefreshInProgress,
    sessionStanding: mapSessionStanding(status.sessionStanding),
    transparencyDegradedLogIds: [...status.transparencyDegradedLogIds],
    transparencyFreshnessError: status.transparencyFreshnessError ?? null,
    transparencyFreshnessStatus: mapTransparencyFreshnessStatus(
      status.transparencyFreshnessStatus,
    ),
    treeReady: status.treeReady,
  };
}
