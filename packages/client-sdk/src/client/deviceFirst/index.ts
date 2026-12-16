import type { DocumentSummary } from "../../data/documents/documentSummary";
import type {
  ContainerContentsStore,
  ContainerContentsStoreOptions,
  ContainerNode,
} from "../../stores/container-contents/types";
import type { ContainerContentsStoreWorkflowRuntime } from "../../workflows/container-contents/runtime";

export type DocumentIndexState =
  | { readonly status: "idle" }
  | {
      readonly indexedCount: number;
      readonly status: "indexing";
      readonly totalCount: number;
    }
  | {
      readonly indexedCount: number;
      readonly status: "ready";
      readonly totalCount: number;
    }
  | { readonly message: string; readonly status: "error" };

export interface DocumentIndexSnapshot {
  readonly revision: number;
  readonly state: DocumentIndexState;
}

export type DocumentIndexName = "calendar" | "search";

export interface DocumentIndexesSnapshot {
  readonly calendar: DocumentIndexSnapshot;
  readonly search: DocumentIndexSnapshot;
}

export interface DocumentIndexes {
  getSnapshot(): DocumentIndexesSnapshot;
  subscribe(listener: () => void): () => void;
  retain(): () => void;
  requestRefresh(): void;
}

export interface LocalProjectionSnapshot {
  ready: boolean;
  containers: ReadonlyArray<ContainerNode>;
  documentSummariesByContainerId: ReadonlyMap<
    string,
    ReadonlyArray<DocumentSummary>
  >;
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>;
}

export interface LocalProjectionView {
  getSnapshot: () => LocalProjectionSnapshot;
  subscribe: (listener: () => void) => () => void;
  setActiveContainer: (containerId: string | null) => void;
  updateRuntime: (runtime: ContainerContentsStoreWorkflowRuntime) => void;
}

export type ReconcilePriority = "active" | "idle";

export interface RefreshRequestOptions {
  readonly freshListing?: boolean;
  readonly signal?: AbortSignal | undefined;
}

export interface ReconciliationService {
  start: () => void;
  setActiveContainer: (containerId: string | null) => void;
  enqueueContainer: (
    containerId: string,
    priority: ReconcilePriority,
    force?: boolean,
    documentId?: string,
  ) => void;
  enqueueIdleBackfill: () => void;
  resumeOwedDiscovery: () => void;
  resetDiscovered: () => void;
  reconcileRootContainersNow: (
    options?: RefreshRequestOptions,
  ) => Promise<void>;
  reconcileNow: (options?: RefreshRequestOptions) => Promise<void>;
  catchUpNow: (options?: RefreshRequestOptions) => Promise<void>;
  reconcileAcknowledgedConnection: () => Promise<void>;
  stop: () => void;
}

export interface DeviceFirstContainerContents {
  readonly containerStore: ContainerContentsStore;
  readonly documentIndexes: DocumentIndexes;
  readonly reconciler: ReconciliationService;
  readonly view: LocalProjectionView;
}

export interface DeviceFirst {
  open(
    options?: ContainerContentsStoreOptions | undefined,
  ): DeviceFirstContainerContents;
  dispose(): void;
}
