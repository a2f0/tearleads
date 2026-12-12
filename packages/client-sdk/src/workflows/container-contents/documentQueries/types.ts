import type { StoredDocumentKind } from "../../../data/documents/documentKinds";
import type { DocumentSummary } from "../../../data/documents/documentSummary";
import type { ContainerDocumentTombstoneInput } from "../../../data/persistence/documents/documentsPersistence";
import type { ContainerContentsWorkflowSqlRuntime } from "../runtime";
import type { ContainerDocumentObjectSyncState } from "../syncState";

export interface ContainerDocumentLinkInput {
  containerIds: ReadonlyArray<string>;
  documentId: string;
}

export type ContainerDocumentTombstone = ContainerDocumentTombstoneInput;

export type ContainerItemSortKey = "name" | "type" | "created" | "modified";
export type ContainerItemSortDirection = "asc" | "desc";

export interface ContainerItemSort {
  direction: ContainerItemSortDirection;
  key: ContainerItemSortKey;
}

/** The attachment a listed document shows as its avatar, held on this device. */
export interface DocumentListAvatar {
  readonly byteLength: number;
  readonly mimeType: string | null;
  readonly storageKey: string;
}

export type ContainerItemRow =
  | {
      createdAt: string | null;
      id: string;
      icon?: string | null;
      itemKind: "container";
      name: string;
      organizationId?: string | null | undefined;
      syncState: ContainerDocumentObjectSyncState;
      updatedAt: string | null;
    }
  | {
      /** Null without an avatar, or until its bytes are on this device. */
      avatar: DocumentListAvatar | null;
      containerId: string | null;
      createdAt: string | null;
      documentId: string | null;
      documentKind: StoredDocumentKind;
      icon?: string | null;
      itemKind: "document";
      localId: string;
      name: string;
      organizationId?: string | null | undefined;
      syncState: ContainerDocumentObjectSyncState;
      updatedAt: string | null;
    };

export interface ContainerItemWindow {
  rows: ReadonlyArray<ContainerItemRow>;
  totalCount: number;
}

export interface ContainerDocumentSidebarRow {
  containerId: string | null;
  documentId: string | null;
  documentKind: StoredDocumentKind;
  icon?: string | null;
  localId: string;
  organizationId?: string | null | undefined;
  syncState: ContainerDocumentObjectSyncState;
  title: string;
  updatedAt: string | null;
}

export interface ContainerDocumentSidebarWindow {
  rows: ReadonlyArray<ContainerDocumentSidebarRow>;
  totalCount: number;
}

export interface ContainerContentsDocumentRuntimeTarget {
  documentId: string | null;
  localId: string;
  /**
   * The container whose workflow runtime hosts the document store. Null for
   * a last-link orphan (docs/sync/edge-cases.md row 3): the documents
   * runtime accepts a null container scope, and the orphan's own sync pass
   * resolves its fate against the server (403 park / 404 destroy).
   */
  runtimeContainerId: string | null;
}

export type ContainerDocumentQueriesRuntime =
  ContainerContentsWorkflowSqlRuntime;

export interface ContainerDocumentPrimeStore {
  getSnapshot?: () => { ready: boolean };
  requestSync: () => void;
}

export interface ContainerDocumentProbeStore {
  requestRemoteSync: () => void;
}

export interface ContainerDocumentPrimeHost<TRuntime> {
  documentWorkflowRuntime: (containerId: string | null) => TRuntime;
  openDocumentStore: (input: {
    documentId: string | null;
    localId: string;
    runtime: TRuntime;
  }) => ContainerDocumentPrimeStore;
}

export interface ContainerDocumentProbeHost<TRuntime> {
  documentWorkflowRuntime: (containerId: string | null) => TRuntime;
  openDocumentStore: (input: {
    documentId: string | null;
    localId: string;
    runtime: TRuntime;
  }) => ContainerDocumentProbeStore;
}

export interface ContainerContentsSharedDocumentSummaries {
  documentSummaries: ReadonlyArray<DocumentSummary>;
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>;
}

export interface ContainerContentsContainerSubtreeState {
  container: {
    id: string;
    parentId: string | null;
  };
}
