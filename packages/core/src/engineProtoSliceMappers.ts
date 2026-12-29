import type { MessageInitShape } from "@bufbuild/protobuf";
import { toOptionalUint32 } from "./engineProtoBackupMethods";
import { mapContainerSummary } from "./engineProtoContainerMappers";
import {
  mapDocumentHistoryItem,
  mapReadDocumentResponse,
} from "./engineProtoDocumentMappers";
import {
  mapDocumentSummary,
  mapPeerWriters,
  mapVerifiedAttributionSpan,
} from "./engineProtoDocumentShared";
import {
  mapLocalIntent,
  mapLocalSyncNotice,
  mapOrgReadModel,
  mapSecurityIncident,
} from "./engineProtoOrgMappers";
import { mapContactSummary } from "./engineProtoQueryListMappers";
import { mapCalendarItem } from "./engineProtoQueryMappers";
import {
  mapProtoSyncStatus,
  mapRealtimeState,
  mapSyncLifecycle,
} from "./engineProtoSyncTypes";
import {
  type EngineSliceId,
  type EngineSliceParamsMap,
  type EngineSliceRevisionEntry,
  type EngineSliceSnapshot,
  isEngineSliceId,
} from "./engineSliceTypes";
import type {
  GetSliceSnapshotRequestSchema,
  GetSliceSnapshotResponse,
  ListSliceRevisionsResponse,
} from "./generated/tearleads/engine/v1/slices_pb";
import { assertWellFormedString } from "./rpc";

type SliceSnapshotRequestInit = MessageInitShape<
  typeof GetSliceSnapshotRequestSchema
>;

function optWf(field: string, value: string | undefined): string | undefined {
  if (value !== undefined) {
    assertWellFormedString(field, value);
  }
  return value;
}

function wfArray(
  field: string,
  values: ReadonlyArray<string> | undefined,
): string[] {
  if (!values) return [];
  return values.map((v) => {
    assertWellFormedString(field, v);
    return v;
  });
}

const SLICE_REQUEST_BUILDERS: {
  readonly [K in EngineSliceId]: (
    params?: EngineSliceParamsMap[K],
  ) => SliceSnapshotRequestInit;
} = {
  calendar: (p) => {
    const startDate = optWf("startDate", p?.startDate);
    const endDate = optWf("endDate", p?.endDate);
    return {
      params: {
        case: "calendar",
        value: {
          ...(endDate !== undefined ? { endDate } : {}),
          ...(startDate !== undefined ? { startDate } : {}),
        },
      },
    };
  },
  contacts: (p) => {
    const containerId = optWf("containerId", p?.containerId);
    const limit = toOptionalUint32(p?.limit, "limit");
    return {
      params: {
        case: "contacts",
        value: {
          ...(containerId !== undefined ? { containerId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      },
    };
  },
  "document-history": (p) => {
    const localId = optWf("localId", p?.localId);
    const limit = toOptionalUint32(p?.limit, "limit");
    return {
      params: {
        case: "documentHistory",
        value: {
          includePayloads: p?.includePayloads === true,
          ...(limit !== undefined ? { limit } : {}),
          ...(localId !== undefined ? { localId } : {}),
        },
      },
    };
  },
  "document-session": (p) => {
    const localId = optWf("localId", p?.localId);
    return {
      params: {
        case: "documentSession",
        value: {
          ...(localId !== undefined ? { localId } : {}),
        },
      },
    };
  },
  explorer: (p) => {
    const organizationId = optWf("organizationId", p?.organizationId);
    const containerId = optWf("containerId", p?.containerId);
    const searchQuery = optWf("searchQuery", p?.searchQuery);
    const limit = toOptionalUint32(p?.limit, "limit");
    return {
      params: {
        case: "explorer",
        value: {
          ...(containerId !== undefined ? { containerId } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(organizationId !== undefined ? { organizationId } : {}),
          ...(searchQuery !== undefined ? { searchQuery } : {}),
        },
      },
    };
  },
  favorites: (p) => ({
    params: {
      case: "favorites",
      value: {
        containerIds: wfArray("containerIds", p?.containerIds),
        documentLocalIds: wfArray("documentLocalIds", p?.documentLocalIds),
      },
    },
  }),
  "org-manager": (p) => {
    const organizationId = optWf("organizationId", p?.organizationId);
    const requesterUserId = optWf("requesterUserId", p?.requesterUserId);
    return {
      params: {
        case: "orgManager",
        value: {
          ...(organizationId !== undefined ? { organizationId } : {}),
          ...(requesterUserId !== undefined ? { requesterUserId } : {}),
        },
      },
    };
  },
  runtime: () => ({ params: { case: "runtime", value: {} } }),
  "sync-queues": (p) => {
    const lane = optWf("lane", p?.lane);
    const status = optWf("status", p?.status);
    const limit = toOptionalUint32(p?.limit, "limit");
    return {
      params: {
        case: "syncQueues",
        value: {
          ...(lane !== undefined ? { lane } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(status !== undefined ? { status } : {}),
        },
      },
    };
  },
  "system-monitor": (p) => {
    const incidentLimit = toOptionalUint32(p?.incidentLimit, "incidentLimit");
    const intentLimit = toOptionalUint32(p?.intentLimit, "intentLimit");
    return {
      params: {
        case: "systemMonitor",
        value: {
          ...(incidentLimit !== undefined ? { incidentLimit } : {}),
          ...(intentLimit !== undefined ? { intentLimit } : {}),
        },
      },
    };
  },
};

export function buildGetSliceSnapshotRequest<K extends EngineSliceId>(
  slice: K,
  params?: EngineSliceParamsMap[K],
): SliceSnapshotRequestInit {
  return SLICE_REQUEST_BUILDERS[slice](params);
}

const SLICE_RESPONSE_MAPPERS: {
  readonly [K in EngineSliceId]: (
    revision: number,
    state: GetSliceSnapshotResponse["state"],
  ) => EngineSliceSnapshot<K>;
} = {
  calendar: (revision, state) => {
    if (state.case !== "calendar") {
      throw new Error("GetSliceSnapshot missing calendar state");
    }
    const v = state.value;
    return {
      revision,
      slice: "calendar",
      state: {
        endDate: v.endDate,
        items: v.items.map(mapCalendarItem),
        startDate: v.startDate,
      },
    };
  },
  contacts: (revision, state) => {
    if (state.case !== "contacts") {
      throw new Error("GetSliceSnapshot missing contacts state");
    }
    return {
      revision,
      slice: "contacts",
      state: { contacts: state.value.contacts.map(mapContactSummary) },
    };
  },
  "document-history": (revision, state) => {
    if (state.case !== "documentHistory") {
      throw new Error("GetSliceSnapshot missing documentHistory state");
    }
    const v = state.value;
    return {
      revision,
      slice: "document-history",
      state: {
        attributionSpans: v.attributionSpans.map(mapVerifiedAttributionSpan),
        localId: v.localId ?? null,
        updates: v.updates.map(mapDocumentHistoryItem),
      },
    };
  },
  "document-session": (revision, state) => {
    if (state.case !== "documentSession") {
      throw new Error("GetSliceSnapshot missing documentSession state");
    }
    const v = state.value;
    return {
      revision,
      slice: "document-session",
      state: {
        attributionBaselinePeers: [...v.attributionBaselinePeers],
        attributionSpans: v.attributionSpans.map(mapVerifiedAttributionSpan),
        containerIds: [...v.containerIds],
        document: v.document ? mapReadDocumentResponse(v.document) : null,
        localId: v.localId ?? null,
        peerWriters: mapPeerWriters(v.peerWriters),
      },
    };
  },
  explorer: (revision, state) => {
    if (state.case !== "explorer") {
      throw new Error("GetSliceSnapshot missing explorer state");
    }
    const v = state.value;
    return {
      revision,
      slice: "explorer",
      state: {
        containers: v.containers.map(mapContainerSummary),
        documents: v.documents.map(mapDocumentSummary),
        pendingDownloadCount: Number(v.pendingDownloadCount),
        recoveryFolderCount: Number(v.recoveryFolderCount),
        searchContainerIds: [...v.searchContainerIds],
        searchDocumentIds: [...v.searchDocumentIds],
      },
    };
  },
  favorites: (revision, state) => {
    if (state.case !== "favorites") {
      throw new Error("GetSliceSnapshot missing favorites state");
    }
    const v = state.value;
    return {
      revision,
      slice: "favorites",
      state: {
        containers: v.containers.map(mapContainerSummary),
        documents: v.documents.map(mapDocumentSummary),
      },
    };
  },
  "org-manager": (revision, state) => {
    if (state.case !== "orgManager") {
      throw new Error("GetSliceSnapshot missing orgManager state");
    }
    const v = state.value;
    return {
      revision,
      slice: "org-manager",
      state: {
        pausedOrganizationIds: [...v.pausedOrganizationIds],
        readModel: v.readModel ? mapOrgReadModel(v.readModel) : null,
        resumeResets: Object.fromEntries(Object.entries(v.resumeResets)),
      },
    };
  },
  runtime: (revision, state) => {
    if (state.case !== "runtime") {
      throw new Error("GetSliceSnapshot missing runtime state");
    }
    const v = state.value;
    return {
      revision,
      slice: "runtime",
      state: {
        authenticated: v.authenticated,
        lifecycle:
          v.lifecycle !== undefined ? mapSyncLifecycle(v.lifecycle) : null,
        pausedOrganizationCount: Number(v.pausedOrganizationCount),
        realtimeState:
          v.realtimeState !== undefined
            ? mapRealtimeState(v.realtimeState)
            : null,
        schemaVersion: v.schemaVersion,
        syncInitialized: v.syncInitialized,
        tableCount: v.tableCount,
        treeReady: v.treeReady,
        version: v.version,
      },
    };
  },
  "sync-queues": (revision, state) => {
    if (state.case !== "syncQueues") {
      throw new Error("GetSliceSnapshot missing syncQueues state");
    }
    const v = state.value;
    return {
      revision,
      slice: "sync-queues",
      state: {
        intents: v.intents.map(mapLocalIntent),
        notices: v.notices.map(mapLocalSyncNotice),
        orphanedDocumentCount: Number(v.orphanedDocumentCount),
        pendingDownloadCount: Number(v.pendingDownloadCount),
        recoveryFolderCount: Number(v.recoveryFolderCount),
        syncStatus: v.syncStatus ? mapProtoSyncStatus(v.syncStatus) : null,
      },
    };
  },
  "system-monitor": (revision, state) => {
    if (state.case !== "systemMonitor") {
      throw new Error("GetSliceSnapshot missing systemMonitor state");
    }
    const v = state.value;
    return {
      revision,
      slice: "system-monitor",
      state: {
        groupKeyRefusals: v.groupKeyRefusals.map((r) => ({
          groupId: r.groupId,
          organizationId: r.organizationId,
          reason: r.reason,
          userId: r.userId ?? null,
        })),
        pausedOrganizationIds: [...v.pausedOrganizationIds],
        recentIncidents: v.recentIncidents.map(mapSecurityIncident),
        recentIntents: v.recentIntents.map(mapLocalIntent),
        recentNotices: v.recentNotices.map(mapLocalSyncNotice),
        schemaVersion: v.schemaVersion,
        syncStatus: v.syncStatus ? mapProtoSyncStatus(v.syncStatus) : null,
        tableCount: v.tableCount,
        version: v.version,
      },
    };
  },
};

export function mapSliceRevisionsResponse(
  res: ListSliceRevisionsResponse,
): ReadonlyArray<EngineSliceRevisionEntry> {
  return res.revisions.map((entry) => {
    if (!isEngineSliceId(entry.slice)) {
      throw new Error(`Invalid engine slice id: ${entry.slice}`);
    }
    return { revision: Number(entry.revision), slice: entry.slice };
  });
}

export function mapGetSliceSnapshotResponse<K extends EngineSliceId>(
  expectedSlice: K,
  res: GetSliceSnapshotResponse,
): EngineSliceSnapshot<K> {
  if (res.slice !== expectedSlice) {
    throw new Error(
      `Slice snapshot mismatch: expected '${expectedSlice}', got '${res.slice}'`,
    );
  }
  return SLICE_RESPONSE_MAPPERS[expectedSlice](Number(res.revision), res.state);
}
