import type {
  EngineContactSummary,
  EngineDocumentHistoryItem,
  EngineLocalIntentSummary,
  EngineLocalSyncNoticeSummary,
  EngineOrgReadModelResult,
  EngineSecurityIncidentSummary,
  EngineWasmHostBase,
} from "./engineCommandTypes";
import type { EngineListLocalIntentsOptions } from "./engineLocalIntents";
import type {
  EngineDocumentVerifiedAttributionSpan,
  EnginePeerWriterAttribution,
} from "./engineSessionTypes";
import type {
  EngineWasmRealtimeState,
  EngineWasmSyncLifecycle,
  EngineWasmSyncStatus,
} from "./engineWasmSyncTypes";
import type {
  EngineWasmCalendarItem,
  EngineWasmContainerSummary,
  EngineWasmDocumentSummary,
  EngineWasmReadDocumentResult,
} from "./engineWasmTypes";

export const CONTAINER_TREE_ENGINE_SLICE_ID: "explorer" = "explorer";
export const ORGANIZATION_ENGINE_SLICE_ID: "org-manager" = "org-manager";

export const ENGINE_SLICE_IDS = [
  "runtime",
  CONTAINER_TREE_ENGINE_SLICE_ID,
  "document-session",
  "document-history",
  "calendar",
  "sync-queues",
  ORGANIZATION_ENGINE_SLICE_ID,
  "favorites",
  "contacts",
  "system-monitor",
] as const;

export type EngineSliceId = (typeof ENGINE_SLICE_IDS)[number];

const ENGINE_SLICE_ID_SET: ReadonlySet<string> = new Set(ENGINE_SLICE_IDS);

export function isEngineSliceId(value: unknown): value is EngineSliceId {
  return typeof value === "string" && ENGINE_SLICE_ID_SET.has(value);
}

export interface EngineSliceRevisionEntry {
  readonly slice: EngineSliceId;
  readonly revision: number;
}

export interface EngineRuntimeSliceState {
  readonly version: string;
  readonly schemaVersion: number;
  readonly tableCount: number;
  readonly syncInitialized: boolean;
  readonly lifecycle: EngineWasmSyncLifecycle | null;
  readonly authenticated: boolean;
  readonly realtimeState: EngineWasmRealtimeState | null;
  readonly treeReady: boolean;
  readonly pausedOrganizationCount: number;
}

export interface EngineExplorerSliceParams {
  readonly organizationId?: string;
  readonly containerId?: string;
  readonly searchQuery?: string;
  readonly limit?: number;
}

export interface EngineExplorerSliceState {
  readonly containers: ReadonlyArray<EngineWasmContainerSummary>;
  readonly documents: ReadonlyArray<EngineWasmDocumentSummary>;
  readonly searchDocumentIds: ReadonlyArray<string>;
  readonly searchContainerIds: ReadonlyArray<string>;
  readonly pendingDownloadCount?: number;
  readonly recoveryFolderCount?: number;
}

export interface EngineDocumentSessionSliceParams {
  readonly localId?: string;
}

export interface EngineDocumentSessionSliceState {
  readonly localId: string | null;
  readonly document: EngineWasmReadDocumentResult | null;
  readonly containerIds: ReadonlyArray<string>;
  readonly attributionSpans: ReadonlyArray<EngineDocumentVerifiedAttributionSpan>;
  readonly peerWriters: Readonly<Record<string, EnginePeerWriterAttribution>>;
  readonly attributionBaselinePeers: ReadonlyArray<string>;
}

export interface EngineDocumentHistorySliceParams {
  readonly localId?: string;
  readonly includePayloads?: boolean;
  readonly limit?: number;
}

export interface EngineDocumentHistorySliceState {
  readonly localId: string | null;
  readonly updates: ReadonlyArray<EngineDocumentHistoryItem>;
  readonly attributionSpans: ReadonlyArray<EngineDocumentVerifiedAttributionSpan>;
}

export interface EngineCalendarSliceParams {
  readonly startDate?: string;
  readonly endDate?: string;
}

export interface EngineCalendarSliceState {
  readonly startDate: string;
  readonly endDate: string;
  readonly items: ReadonlyArray<EngineWasmCalendarItem>;
}

/** Selects `intents`, as `listLocalIntents` does. */
export type EngineSyncQueuesSliceParams = EngineListLocalIntentsOptions;

export interface EngineSyncQueuesSliceState {
  readonly syncStatus: EngineWasmSyncStatus | null;
  readonly intents: ReadonlyArray<EngineLocalIntentSummary>;
  readonly notices: ReadonlyArray<EngineLocalSyncNoticeSummary>;
  readonly pendingDownloadCount?: number;
  readonly recoveryFolderCount?: number;
  readonly orphanedDocumentCount?: number;
}

export interface EngineOrgManagerSliceParams {
  readonly organizationId?: string;
  readonly requesterUserId?: string;
}

export interface EngineOrgManagerSliceState {
  readonly pausedOrganizationIds: ReadonlyArray<string>;
  readonly resumeResets: Readonly<Record<string, string>>;
  readonly readModel: EngineOrgReadModelResult | null;
}

export interface EngineFavoritesSliceParams {
  readonly containerIds?: ReadonlyArray<string>;
  readonly documentLocalIds?: ReadonlyArray<string>;
}

export interface EngineFavoritesSliceState {
  readonly containers: ReadonlyArray<EngineWasmContainerSummary>;
  readonly documents: ReadonlyArray<EngineWasmDocumentSummary>;
}

export interface EngineContactsSliceParams {
  readonly containerId?: string;
  readonly limit?: number;
}

export interface EngineContactsSliceState {
  readonly contacts: ReadonlyArray<EngineContactSummary>;
}

export interface EngineSystemMonitorSliceParams {
  readonly incidentLimit?: number;
  readonly intentLimit?: number;
}

export interface EngineGroupKeyRefusalSummary {
  readonly organizationId: string;
  readonly groupId: string;
  readonly userId: string | null;
  readonly reason: string;
}

export interface EngineSystemMonitorSliceState {
  readonly version: string;
  readonly schemaVersion: number;
  readonly tableCount: number;
  readonly syncStatus: EngineWasmSyncStatus | null;
  readonly pausedOrganizationIds: ReadonlyArray<string>;
  readonly recentIncidents: ReadonlyArray<EngineSecurityIncidentSummary>;
  readonly recentIntents: ReadonlyArray<EngineLocalIntentSummary>;
  readonly recentNotices: ReadonlyArray<EngineLocalSyncNoticeSummary>;
  readonly groupKeyRefusals: ReadonlyArray<EngineGroupKeyRefusalSummary>;
}

export interface EngineSliceParamsMap {
  readonly runtime: Readonly<Record<string, never>>;
  readonly explorer: EngineExplorerSliceParams;
  readonly "document-session": EngineDocumentSessionSliceParams;
  readonly "document-history": EngineDocumentHistorySliceParams;
  readonly calendar: EngineCalendarSliceParams;
  readonly "sync-queues": EngineSyncQueuesSliceParams;
  readonly "org-manager": EngineOrgManagerSliceParams;
  readonly favorites: EngineFavoritesSliceParams;
  readonly contacts: EngineContactsSliceParams;
  readonly "system-monitor": EngineSystemMonitorSliceParams;
}

export interface EngineSliceStateMap {
  readonly runtime: EngineRuntimeSliceState;
  readonly explorer: EngineExplorerSliceState;
  readonly "document-session": EngineDocumentSessionSliceState;
  readonly "document-history": EngineDocumentHistorySliceState;
  readonly calendar: EngineCalendarSliceState;
  readonly "sync-queues": EngineSyncQueuesSliceState;
  readonly "org-manager": EngineOrgManagerSliceState;
  readonly favorites: EngineFavoritesSliceState;
  readonly contacts: EngineContactsSliceState;
  readonly "system-monitor": EngineSystemMonitorSliceState;
}

export type EngineSliceSnapshot<K extends EngineSliceId = EngineSliceId> = {
  readonly [S in K]: {
    readonly slice: S;
    readonly revision: number;
    readonly state: EngineSliceStateMap[S];
  };
}[K];

export type EngineSliceView<K extends EngineSliceId = EngineSliceId> =
  | {
      readonly status: "loading";
      readonly slice: K;
      readonly revision: number | null;
      readonly state: EngineSliceStateMap[K] | null;
      readonly error: null;
    }
  | {
      readonly status: "ready";
      readonly slice: K;
      readonly revision: number;
      readonly state: EngineSliceStateMap[K];
      readonly error: null;
    }
  | {
      readonly status: "error";
      readonly slice: K;
      readonly revision: number | null;
      readonly state: EngineSliceStateMap[K] | null;
      readonly error: string;
    };

export interface EngineSliceMethods {
  listSliceRevisions(): ReadonlyArray<EngineSliceRevisionEntry>;
  getSliceSnapshot<K extends EngineSliceId>(
    slice: K,
    params?: EngineSliceParamsMap[K],
  ): EngineSliceSnapshot<K>;
}

export interface EngineWasmHost
  extends EngineWasmHostBase,
    EngineSliceMethods {}
