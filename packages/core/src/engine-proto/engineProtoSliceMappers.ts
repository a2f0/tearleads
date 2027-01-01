import type { MessageInitShape } from "@bufbuild/protobuf";
import {
  type EngineSliceId,
  type EngineSliceParamsMap,
  type EngineSliceRevisionEntry,
  type EngineSliceSnapshot,
  isEngineSliceId,
} from "../engine/engineSliceTypes";
import type {
  GetSliceSnapshotRequestSchema,
  GetSliceSnapshotResponse,
  ListSliceRevisionsResponse,
} from "../generated/tearleads/engine/v1/slices_pb";
import { assertWellFormedString } from "../rpc";
import { toOptionalUint32 } from "./engineProtoBackupMethods";
import { copyOptWfStringFields } from "./engineProtoCodec";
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

type SliceSnapshotRequestInit = MessageInitShape<
  typeof GetSliceSnapshotRequestSchema
>;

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

function optWfStrings<K extends string>(
  source: { readonly [P in K]?: string | undefined } | undefined,
  keys: ReadonlyArray<K>,
): { [P in K]?: string } {
  const out: { [P in K]?: string } = {};
  copyOptWfStringFields(out, source, keys);
  return out;
}

function optUint32s<K extends string>(
  source: { readonly [P in K]?: number | undefined } | undefined,
  keys: ReadonlyArray<K>,
): { [P in K]?: number } {
  const out: { [P in K]?: number } = {};
  if (source) {
    for (const key of keys) {
      const value = toOptionalUint32(source[key], key);
      if (value !== undefined) {
        out[key] = value;
      }
    }
  }
  return out;
}

const SLICE_REQUEST_BUILDERS: {
  readonly [K in EngineSliceId]: (
    params?: EngineSliceParamsMap[K],
  ) => SliceSnapshotRequestInit;
} = {
  calendar: (p) => ({
    params: {
      case: "calendar",
      value: optWfStrings(p, ["startDate", "endDate"]),
    },
  }),
  contacts: (p) => ({
    params: {
      case: "contacts",
      value: {
        ...optWfStrings(p, ["containerId"]),
        ...optUint32s(p, ["limit"]),
      },
    },
  }),
  "document-history": (p) => ({
    params: {
      case: "documentHistory",
      value: {
        ...optWfStrings(p, ["localId"]),
        ...optUint32s(p, ["limit"]),
        includePayloads: p?.includePayloads === true,
      },
    },
  }),
  "document-session": (p) => ({
    params: {
      case: "documentSession",
      value: optWfStrings(p, ["localId"]),
    },
  }),
  explorer: (p) => ({
    params: {
      case: "explorer",
      value: {
        ...optWfStrings(p, ["organizationId", "containerId", "searchQuery"]),
        ...optUint32s(p, ["limit"]),
      },
    },
  }),
  favorites: (p) => ({
    params: {
      case: "favorites",
      value: {
        containerIds: wfArray("containerIds", p?.containerIds),
        documentLocalIds: wfArray("documentLocalIds", p?.documentLocalIds),
      },
    },
  }),
  "org-manager": (p) => ({
    params: {
      case: "orgManager",
      value: optWfStrings(p, ["organizationId", "requesterUserId"]),
    },
  }),
  runtime: () => ({ params: { case: "runtime", value: {} } }),
  "sync-queues": (p) => ({
    params: {
      case: "syncQueues",
      value: {
        ...optWfStrings(p, ["lane", "status"]),
        ...optUint32s(p, ["limit"]),
      },
    },
  }),
  "system-monitor": (p) => ({
    params: {
      case: "systemMonitor",
      value: optUint32s(p, ["incidentLimit", "intentLimit"]),
    },
  }),
};

export function buildGetSliceSnapshotRequest<K extends EngineSliceId>(
  slice: K,
  params?: EngineSliceParamsMap[K],
): SliceSnapshotRequestInit {
  return SLICE_REQUEST_BUILDERS[slice](params);
}

type SliceStateCase = Exclude<
  GetSliceSnapshotResponse["state"]["case"],
  undefined
>;

const SLICE_TO_CASE = {
  calendar: "calendar",
  contacts: "contacts",
  "document-history": "documentHistory",
  "document-session": "documentSession",
  explorer: "explorer",
  favorites: "favorites",
  "org-manager": "orgManager",
  runtime: "runtime",
  "sync-queues": "syncQueues",
  "system-monitor": "systemMonitor",
} as const satisfies Readonly<Record<EngineSliceId, SliceStateCase>>;

function sliceSnapshot<K extends EngineSliceId>(
  revision: number,
  _expectedCase: (typeof SLICE_TO_CASE)[K],
  slice: K,
  state: EngineSliceSnapshot<K>["state"],
): {
  readonly revision: number;
  readonly slice: K;
  readonly state: EngineSliceSnapshot<K>["state"];
} {
  return { revision, slice, state };
}

type SliceStateByCase<C extends SliceStateCase> = Extract<
  GetSliceSnapshotResponse["state"],
  { readonly case: C }
>["value"];

function mapDocumentSessionSlice(
  v: SliceStateByCase<"documentSession">,
): EngineSliceSnapshot<"document-session">["state"] {
  return {
    attributionSpans: v.attributionSpans.map(mapVerifiedAttributionSpan),
    containerIds: [...v.containerIds],
    document: v.document ? mapReadDocumentResponse(v.document) : null,
    localId: v.localId ?? null,
    peerWriters: mapPeerWriters(v.peerWriters),
  };
}

function mapExplorerSlice(
  v: SliceStateByCase<"explorer">,
): EngineSliceSnapshot<"explorer">["state"] {
  return {
    containers: v.containers.map(mapContainerSummary),
    documents: v.documents.map(mapDocumentSummary),
    pendingDownloadCount: Number(v.pendingDownloadCount),
    recoveryFolderCount: Number(v.recoveryFolderCount),
    searchContainerIds: [...v.searchContainerIds],
    searchDocumentIds: [...v.searchDocumentIds],
  };
}

function mapRuntimeSlice(
  v: SliceStateByCase<"runtime">,
): EngineSliceSnapshot<"runtime">["state"] {
  return {
    authenticated: v.authenticated,
    lifecycle: v.lifecycle !== undefined ? mapSyncLifecycle(v.lifecycle) : null,
    pausedOrganizationCount: Number(v.pausedOrganizationCount),
    realtimeState:
      v.realtimeState !== undefined ? mapRealtimeState(v.realtimeState) : null,
    schemaVersion: v.schemaVersion,
    syncInitialized: v.syncInitialized,
    tableCount: v.tableCount,
    treeReady: v.treeReady,
    version: v.version,
  };
}

function mapSyncQueuesSlice(
  v: SliceStateByCase<"syncQueues">,
): EngineSliceSnapshot<"sync-queues">["state"] {
  return {
    intents: v.intents.map(mapLocalIntent),
    notices: v.notices.map(mapLocalSyncNotice),
    orphanedDocumentCount: Number(v.orphanedDocumentCount),
    pendingDownloadCount: Number(v.pendingDownloadCount),
    recoveryFolderCount: Number(v.recoveryFolderCount),
    syncStatus: v.syncStatus ? mapProtoSyncStatus(v.syncStatus) : null,
  };
}

function mapSystemMonitorSlice(
  v: SliceStateByCase<"systemMonitor">,
): EngineSliceSnapshot<"system-monitor">["state"] {
  return {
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
  };
}

function mapValidatedSliceState(
  revision: number,
  state: Exclude<
    GetSliceSnapshotResponse["state"],
    { readonly case: undefined }
  >,
): EngineSliceSnapshot {
  switch (state.case) {
    case "calendar":
      return sliceSnapshot(revision, state.case, "calendar", {
        endDate: state.value.endDate,
        items: state.value.items.map(mapCalendarItem),
        startDate: state.value.startDate,
      });
    case "contacts":
      return sliceSnapshot(revision, state.case, "contacts", {
        contacts: state.value.contacts.map(mapContactSummary),
      });
    case "documentHistory":
      return sliceSnapshot(revision, state.case, "document-history", {
        attributionSpans: state.value.attributionSpans.map(
          mapVerifiedAttributionSpan,
        ),
        localId: state.value.localId ?? null,
        updates: state.value.updates.map(mapDocumentHistoryItem),
      });
    case "documentSession":
      return sliceSnapshot(
        revision,
        state.case,
        "document-session",
        mapDocumentSessionSlice(state.value),
      );
    case "explorer":
      return sliceSnapshot(
        revision,
        state.case,
        "explorer",
        mapExplorerSlice(state.value),
      );
    case "favorites":
      return sliceSnapshot(revision, state.case, "favorites", {
        containers: state.value.containers.map(mapContainerSummary),
        documents: state.value.documents.map(mapDocumentSummary),
      });
    case "orgManager":
      return sliceSnapshot(revision, state.case, "org-manager", {
        pausedOrganizationIds: [...state.value.pausedOrganizationIds],
        readModel: state.value.readModel
          ? mapOrgReadModel(state.value.readModel)
          : null,
        resumeResets: Object.fromEntries(
          Object.entries(state.value.resumeResets),
        ),
      });
    case "runtime":
      return sliceSnapshot(
        revision,
        state.case,
        "runtime",
        mapRuntimeSlice(state.value),
      );
    case "syncQueues":
      return sliceSnapshot(
        revision,
        state.case,
        "sync-queues",
        mapSyncQueuesSlice(state.value),
      );
    case "systemMonitor":
      return sliceSnapshot(
        revision,
        state.case,
        "system-monitor",
        mapSystemMonitorSlice(state.value),
      );
  }
}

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
): EngineSliceSnapshot<K>;
export function mapGetSliceSnapshotResponse(
  expectedSlice: EngineSliceId,
  res: GetSliceSnapshotResponse,
): EngineSliceSnapshot {
  if (res.slice !== expectedSlice) {
    throw new Error(
      `Slice snapshot mismatch: expected '${expectedSlice}', got '${res.slice}'`,
    );
  }
  const expectedCase = SLICE_TO_CASE[expectedSlice];
  if (res.state.case !== expectedCase) {
    throw new Error(`GetSliceSnapshot missing ${expectedCase} state`);
  }
  return mapValidatedSliceState(Number(res.revision), res.state);
}
