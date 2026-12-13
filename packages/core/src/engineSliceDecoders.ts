import {
  decodeContacts,
  decodeHistoryItems,
  decodeIncidents,
  decodeIntents,
  decodeNotices,
  decodeOrgReadModel,
  decodeOrgSyncPauses,
} from "./engineCommandDecoders";
import {
  type EngineSliceId,
  type EngineSliceRevisionEntry,
  type EngineSliceSnapshot,
  isEngineSliceId,
} from "./engineSliceTypes";
import {
  asArray,
  asRecord,
  decodeCalendarItems,
  decodeContainers,
  decodeDocuments,
  decodeReadDocumentResult,
  decodeStringArray,
  optStringOrNull,
  prop,
  reqBoolean,
  reqNumber,
  reqString,
} from "./engineWasmDecoders";
import { decodeSyncStatus } from "./engineWasmSyncDecoders";
import type {
  EngineWasmRealtimeState,
  EngineWasmSyncLifecycle,
} from "./engineWasmSyncTypes";

function optLifecycle(
  obj: Record<string, unknown>,
  key: string,
): EngineWasmSyncLifecycle | null {
  const raw = optStringOrNull(obj, key, "runtimeSlice");
  if (raw === null) return null;
  if (raw === "active" || raw === "logged_out") return raw;
  throw new Error(`Invalid runtime slice lifecycle: ${raw}`);
}

function optRealtimeState(
  obj: Record<string, unknown>,
  key: string,
): EngineWasmRealtimeState | null {
  const raw = optStringOrNull(obj, key, "runtimeSlice");
  if (raw === null) return null;
  switch (raw) {
    case "disconnected":
    case "connecting":
    case "awaiting_tree":
    case "declaring_initial":
    case "acknowledged":
    case "closed":
      return raw;
    default:
      throw new Error(`Invalid runtime slice realtimeState: ${raw}`);
  }
}

function decodeOptionalSyncStatus(raw: unknown, label: string) {
  if (raw === null || raw === undefined) return null;
  return decodeSyncStatus(asRecord(raw, label));
}

function decodeRuntimeSlice(
  revision: number,
  state: Record<string, unknown>,
): EngineSliceSnapshot<"runtime"> {
  return {
    revision,
    slice: "runtime",
    state: {
      authenticated: reqBoolean(state, "authenticated", "runtimeSlice"),
      lifecycle: optLifecycle(state, "lifecycle"),
      pausedOrganizationCount: reqNumber(
        state,
        "pausedOrganizationCount",
        "runtimeSlice",
      ),
      realtimeState: optRealtimeState(state, "realtimeState"),
      schemaVersion: reqNumber(state, "schemaVersion", "runtimeSlice"),
      syncInitialized: reqBoolean(state, "syncInitialized", "runtimeSlice"),
      tableCount: reqNumber(state, "tableCount", "runtimeSlice"),
      treeReady: reqBoolean(state, "treeReady", "runtimeSlice"),
      version: reqString(state, "version", "runtimeSlice"),
    },
  };
}

function optCount(
  state: Record<string, unknown>,
  key: string,
  label: string,
): number | undefined {
  const val = prop(state, key);
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error(`Invalid ${label}: '${key}' must be a finite number`);
  }
  return val;
}

function decodeExplorerSlice(
  revision: number,
  state: Record<string, unknown>,
): EngineSliceSnapshot<"explorer"> {
  const pendingDownloadCount = optCount(
    state,
    "pendingDownloadCount",
    "explorerSlice",
  );
  const recoveryFolderCount = optCount(
    state,
    "recoveryFolderCount",
    "explorerSlice",
  );
  return {
    revision,
    slice: "explorer",
    state: {
      containers: decodeContainers(state),
      documents: decodeDocuments(state),
      ...(pendingDownloadCount !== undefined ? { pendingDownloadCount } : {}),
      ...(recoveryFolderCount !== undefined ? { recoveryFolderCount } : {}),
      searchContainerIds: decodeStringArray(
        state,
        "searchContainerIds",
        "explorerSlice",
      ),
      searchDocumentIds: decodeStringArray(
        state,
        "searchDocumentIds",
        "explorerSlice",
      ),
    },
  };
}

function decodeDocumentSessionSlice(
  revision: number,
  state: Record<string, unknown>,
): EngineSliceSnapshot<"document-session"> {
  const rawDoc = prop(state, "document");
  return {
    revision,
    slice: "document-session",
    state: {
      containerIds: decodeStringArray(
        state,
        "containerIds",
        "documentSessionSlice",
      ),
      document:
        rawDoc === null || rawDoc === undefined
          ? null
          : decodeReadDocumentResult(
              asRecord(rawDoc, "documentSessionSlice.document"),
            ),
      localId: optStringOrNull(state, "localId", "documentSessionSlice"),
    },
  };
}

function decodeOrgManagerSlice(
  revision: number,
  state: Record<string, unknown>,
): EngineSliceSnapshot<"org-manager"> {
  const pauses = decodeOrgSyncPauses(state);
  const rawModel = prop(state, "readModel");
  return {
    revision,
    slice: "org-manager",
    state: {
      pausedOrganizationIds: pauses.pausedOrganizationIds,
      readModel:
        rawModel === null || rawModel === undefined
          ? null
          : decodeOrgReadModel(asRecord(rawModel, "orgManagerSlice.model")),
      resumeResets: pauses.resumeResets,
    },
  };
}

function decodeSystemMonitorSlice(
  revision: number,
  state: Record<string, unknown>,
): EngineSliceSnapshot<"system-monitor"> {
  return {
    revision,
    slice: "system-monitor",
    state: {
      pausedOrganizationIds: decodeStringArray(
        state,
        "pausedOrganizationIds",
        "systemMonitorSlice",
      ),
      recentIncidents: decodeIncidents({
        incidents: prop(state, "recentIncidents"),
      }),
      recentIntents: decodeIntents({ intents: prop(state, "recentIntents") }),
      recentNotices: decodeNotices({ notices: prop(state, "recentNotices") }),
      schemaVersion: reqNumber(state, "schemaVersion", "systemMonitorSlice"),
      syncStatus: decodeOptionalSyncStatus(
        prop(state, "syncStatus"),
        "systemMonitorSlice.syncStatus",
      ),
      tableCount: reqNumber(state, "tableCount", "systemMonitorSlice"),
      version: reqString(state, "version", "systemMonitorSlice"),
    },
  };
}

const SLICE_SNAPSHOT_DECODERS: {
  readonly [K in EngineSliceId]: (
    revision: number,
    state: Record<string, unknown>,
  ) => EngineSliceSnapshot<K>;
} = {
  calendar: (revision, state) => ({
    revision,
    slice: "calendar",
    state: {
      endDate: reqString(state, "endDate", "calendarSlice"),
      items: decodeCalendarItems(state),
      startDate: reqString(state, "startDate", "calendarSlice"),
    },
  }),
  contacts: (revision, state) => ({
    revision,
    slice: "contacts",
    state: { contacts: decodeContacts(state) },
  }),
  "document-history": (revision, state) => ({
    revision,
    slice: "document-history",
    state: {
      localId: optStringOrNull(state, "localId", "documentHistorySlice"),
      updates: decodeHistoryItems(state),
    },
  }),
  "document-session": decodeDocumentSessionSlice,
  explorer: decodeExplorerSlice,
  favorites: (revision, state) => ({
    revision,
    slice: "favorites",
    state: {
      containers: decodeContainers(state),
      documents: decodeDocuments(state),
    },
  }),
  "org-manager": decodeOrgManagerSlice,
  runtime: decodeRuntimeSlice,
  "sync-queues": (revision, state) => {
    const pendingDownloadCount = optCount(
      state,
      "pendingDownloadCount",
      "syncQueuesSlice",
    );
    const recoveryFolderCount = optCount(
      state,
      "recoveryFolderCount",
      "syncQueuesSlice",
    );
    const orphanedDocumentCount = optCount(
      state,
      "orphanedDocumentCount",
      "syncQueuesSlice",
    );
    return {
      revision,
      slice: "sync-queues",
      state: {
        intents: decodeIntents(state),
        notices: decodeNotices(state),
        ...(orphanedDocumentCount !== undefined
          ? { orphanedDocumentCount }
          : {}),
        ...(pendingDownloadCount !== undefined ? { pendingDownloadCount } : {}),
        ...(recoveryFolderCount !== undefined ? { recoveryFolderCount } : {}),
        syncStatus: decodeOptionalSyncStatus(
          prop(state, "syncStatus"),
          "syncQueuesSlice.syncStatus",
        ),
      },
    };
  },
  "system-monitor": decodeSystemMonitorSlice,
};

export function decodeSliceRevisions(
  res: Record<string, unknown>,
): ReadonlyArray<EngineSliceRevisionEntry> {
  return asArray(prop(res, "revisions"), "listSliceRevisions").map((entry) => {
    const rec = asRecord(entry, "sliceRevision");
    const rawSlice = reqString(rec, "slice", "sliceRevision");
    if (!isEngineSliceId(rawSlice)) {
      throw new Error(`Invalid engine slice id: ${rawSlice}`);
    }
    return {
      revision: reqNumber(rec, "revision", "sliceRevision"),
      slice: rawSlice,
    };
  });
}

export function decodeSliceSnapshot<K extends EngineSliceId>(
  expectedSlice: K,
  res: Record<string, unknown>,
): EngineSliceSnapshot<K> {
  const rawSlice = reqString(res, "slice", "getSliceSnapshot");
  if (rawSlice !== expectedSlice) {
    throw new Error(
      `Slice snapshot mismatch: expected '${expectedSlice}', got '${rawSlice}'`,
    );
  }
  const revision = reqNumber(res, "revision", "getSliceSnapshot");
  const stateObj = asRecord(prop(res, "state"), "getSliceSnapshot.state");
  return SLICE_SNAPSHOT_DECODERS[expectedSlice](revision, stateObj);
}
