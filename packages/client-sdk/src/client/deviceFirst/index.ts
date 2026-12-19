import type { DocumentSummary } from "../../data/documents/documentSummary";
import type {
  ContainerContentsStore,
  ContainerContentsStoreOptions,
  ContainerNode,
} from "../../stores/container-contents/types";
import type { ContainerContentsStoreRuntime } from "../../workflows/shared/shellRuntimeTypes";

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

/** Compare two of these to learn how a container's documents changed. */
export interface DocumentFolderFingerprints {
  /** Changes with anything that a document summary shows. */
  readonly content: string;
  readonly documentCount: number;
  /** Changes also when a document gets its remote ID or another place. */
  readonly identities: string;
  /** Changes only when a document enters or leaves. */
  readonly members: string;
  /** Changes with what waits to sync and with what failed to. */
  readonly sync: string;
}

export interface LocalProjectionSnapshot {
  ready: boolean;
  containers: ReadonlyArray<ContainerNode>;
  /**
   * Changes with what a container's row shows and `containers` does not carry:
   * the server's times, and what waits to sync or failed to.
   */
  containerDigest?: string;
  /**
   * Every container that holds documents, and under `null` the documents that
   * no container holds. A linked document counts in each of its containers. A
   * view without an engine has none.
   */
  documentFolders?: ReadonlyMap<string | null, DocumentFolderFingerprints>;
  /**
   * All documents of each container that was active in this view. A container
   * that never was has no entry, which does not mean that it is empty: ask
   * `documentFolders`.
   */
  documentSummariesByContainerId: ReadonlyMap<
    string,
    ReadonlyArray<DocumentSummary>
  >;
  /** Read by nothing. It can go once the test harness no longer sets it. */
  linkedContainerIdsByDocumentId?: ReadonlyMap<string, ReadonlyArray<string>>;
}

export interface LocalProjectionView {
  getSnapshot: () => LocalProjectionSnapshot;
  subscribe: (listener: () => void) => () => void;
  setActiveContainer: (containerId: string | null) => void;
  updateRuntime: (runtime: ContainerContentsStoreRuntime) => void;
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
