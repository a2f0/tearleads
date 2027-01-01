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
import { createEnumDecoder } from "./engineProtoCodec";

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Invalid engine ${label}: expected object`);
  }
  return value;
}

export const mapSyncLifecycle = createEnumDecoder<
  SyncLifecycle,
  EngineWasmSyncLifecycle
>("proto sync lifecycle", {
  [SyncLifecycle.ACTIVE]: "active",
  [SyncLifecycle.LOGGED_OUT]: "logged_out",
});

export const mapRealtimeState = createEnumDecoder<
  RealtimeState,
  EngineWasmRealtimeState
>("proto realtime state", {
  [RealtimeState.DISCONNECTED]: "disconnected",
  [RealtimeState.CONNECTING]: "connecting",
  [RealtimeState.AWAITING_TREE]: "awaiting_tree",
  [RealtimeState.DECLARING_INITIAL]: "declaring_initial",
  [RealtimeState.ACKNOWLEDGED]: "acknowledged",
  [RealtimeState.CLOSED]: "closed",
});

const mapSessionStanding = createEnumDecoder<
  SessionStanding,
  EngineWasmSessionStanding
>("proto session standing", {
  [SessionStanding.USABLE]: "usable",
  [SessionStanding.RENEWING]: "renewing",
  [SessionStanding.SIGN_IN_REQUIRED]: "sign_in_required",
});

const mapSyncHttpMethod = createEnumDecoder<
  SyncHttpMethod,
  "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
>("proto sync HTTP method", {
  [SyncHttpMethod.GET]: "GET",
  [SyncHttpMethod.POST]: "POST",
  [SyncHttpMethod.PUT]: "PUT",
  [SyncHttpMethod.PATCH]: "PATCH",
  [SyncHttpMethod.DELETE]: "DELETE",
});

export const mapRemoteWorkflowKind = createEnumDecoder<
  RemoteWorkflowKind,
  EngineWasmRemoteWorkflowKind
>("proto remote workflow kind", {
  [RemoteWorkflowKind.REMOTE_CONTAINER_MUTATION]: "remoteContainerMutation",
  [RemoteWorkflowKind.REMOTE_AUTH_WORKFLOW]: "remoteAuthWorkflow",
  [RemoteWorkflowKind.REMOTE_ORG_WORKFLOW]: "remoteOrgWorkflow",
  [RemoteWorkflowKind.REMOTE_ROOT_ADMIN]: "remoteRootAdmin",
  [RemoteWorkflowKind.CONTAINER_DELETE_PURGE]: "containerDeletePurge",
});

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

type LocalOrRemoteOutcome =
  | { readonly case: "local"; readonly value: unknown }
  | { readonly case: "remoteSyncStatus"; readonly value: SyncStatus }
  | { readonly case: undefined; readonly value?: undefined };

export function mapLocalOrRemoteOutcome<
  TOutcome extends LocalOrRemoteOutcome,
  TLocalResult,
>(
  outcome: TOutcome,
  label: string,
  mapLocal: (
    value: Extract<TOutcome, { readonly case: "local" }>["value"],
  ) => TLocalResult,
):
  | (TLocalResult & { readonly mode: "local" })
  | { readonly mode: "remote"; readonly syncStatus: EngineWasmSyncStatus };
export function mapLocalOrRemoteOutcome(
  outcome: LocalOrRemoteOutcome,
  label: string,
  mapLocal: (value: unknown) => object,
) {
  if (outcome.case === "local") {
    return { ...mapLocal(outcome.value), mode: "local" };
  }
  if (outcome.case === "remoteSyncStatus") {
    return { mode: "remote", syncStatus: mapProtoSyncStatus(outcome.value) };
  }
  throw new Error(`Missing outcome in ${label} response`);
}
