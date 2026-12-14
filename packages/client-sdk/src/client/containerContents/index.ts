import type { DocumentSummary } from "../../data/documents/documentSummary";
import {
  type ContainerContentsStore,
  type ContainerContentsStoreOptions,
  getOrCreateContainerContentsStore,
} from "../../stores/container-contents";
import { openDocumentStore } from "../../stores/documents";
import { loadReaderDocumentEditAttribution } from "../../workflows/container-contents/attribution/attributionVoids";
import {
  type DocumentAttributionRangesInput,
  type DocumentAttributionRangesPage,
  loadDocumentAttributionRanges,
} from "../../workflows/container-contents/attribution/documentAttributionRanges";
import {
  type ListCalendarSourcesInput,
  type ListCalendarSourcesResult,
  listLocalCalendarSources,
  type QueryCalendarItemsInput,
  type QueryCalendarItemsResult,
  queryLocalCalendarItems,
  type SearchCalendarItemsInput,
  type SearchCalendarItemsResult,
  searchLocalCalendarItems,
} from "../../workflows/container-contents/calendar";
import {
  type ContainerDocumentQueries,
  createContainerDocumentQueriesFromRuntime,
} from "../../workflows/container-contents/documentQueries";
import {
  type BlobInfoInput,
  type BlobInfoList,
  listBlobInfo,
} from "../../workflows/container-contents/info/blobInfo";
import {
  type ContainerInfo,
  loadContainerInfo,
} from "../../workflows/container-contents/info/containerInfo";
import {
  type DocumentInfo,
  loadDocumentInfo,
} from "../../workflows/container-contents/info/documentInfo";
import {
  type ContainerContentsStoreWorkflowRuntime,
  createContainerContentsDocumentsRuntime,
} from "../../workflows/container-contents/runtime";
import {
  type DocumentSearchInput,
  type DocumentSearchResult,
  searchLocalDocuments,
  syncContainerSearchIndex,
} from "../../workflows/container-contents/search";
import { createContainerDocumentObjectSyncState } from "../../workflows/container-contents/syncState";
import {
  backfillDocumentCalendarIndex,
  backfillDocumentSearchIndex,
  type DocumentCalendarBackfillStatus,
  type DocumentSearchBackfillStatus,
} from "../../workflows/documents";
import {
  createOrganizationReadModelCoordinator,
  type OrganizationReadModelCoordinator,
} from "../organizations/organizationReadModels";
import type {
  InternalRuntime,
  InternalWorkflowRuntimeInput,
} from "../runtime/workflowRuntime";
import { discoverContainerDocumentsForRuntime } from "./documentDiscovery";
import { createContainerDocumentLinks } from "./documentLinks";
import { createStoreRuntime } from "./storeRuntime";

export { createStoreRuntime as createContainerContentsStoreRuntime };

import type {
  ContainerContents,
  ContainerDocumentLinks,
  ContainerInfoInput,
  DocumentInfoInput,
  EnsureDocumentCalendarIndexOptions,
  EnsureDocumentSearchIndexOptions,
} from "./types";

export type {
  ContainerContentsContextValue,
  ContainerContentsStore,
  ContainerContentsStoreOptions,
  ContainerNode,
} from "../../stores/container-contents";
export type {
  DocumentAttributionRangesInput,
  DocumentAttributionRangesPage,
} from "../../workflows/container-contents/attribution/documentAttributionRanges";
export type {
  CalendarItemRow,
  CalendarQueryScope,
  CalendarSearchResultRow,
  CalendarSourceRow,
  ListCalendarSourcesInput,
  ListCalendarSourcesResult,
  QueryCalendarItemsInput,
  QueryCalendarItemsResult,
  SearchCalendarItemsInput,
  SearchCalendarItemsResult,
} from "../../workflows/container-contents/calendar";
export type {
  ContainerDocumentQueries,
  ContainerDocumentSidebarRow,
  ContainerItemRow,
  ContainerItemSort,
  ContainerItemSortDirection,
  ContainerItemSortKey,
} from "../../workflows/container-contents/documentQueries";
export type { SetLinkedContainerIdsForDocument } from "../../workflows/container-contents/documentQueries/documentStructure";
export type {
  BlobInfo,
  BlobInfoAttachmentKind,
  BlobInfoDocumentReference,
  BlobInfoInput,
  BlobInfoList,
  BlobInfoSort,
  BlobInfoSortDirection,
  BlobInfoSortKey,
} from "../../workflows/container-contents/info/blobInfo";
export type {
  ContainerInfo,
  ContainerShareAccessLevel,
} from "../../workflows/container-contents/info/containerInfo";
export type { DocumentInfo } from "../../workflows/container-contents/info/documentInfo";
export type {
  PendingWriteQueueItem,
  PendingWriteQueueItemStatus,
  PendingWriteQueueObjectKind,
  PendingWriteQueueOperation,
  PendingWriteQueueOperationKind,
  PendingWriteQueueOperationStatus,
} from "../../workflows/container-contents/pendingWrites";
export type {
  DocumentSearchContainerRow,
  DocumentSearchDocumentRow,
  DocumentSearchInput,
  DocumentSearchItemKind,
  DocumentSearchMatchField,
  DocumentSearchResult,
  DocumentSearchResultRow,
  DocumentSearchScope,
  DocumentSearchSnippet,
  DocumentSearchSnippetSegment,
  DocumentSearchSort,
  DocumentSearchSortDirection,
  DocumentSearchSortKey,
} from "../../workflows/container-contents/search";
export type {
  ContainerDocumentObjectSyncState,
  ContainerDocumentObjectSyncStatus,
} from "../../workflows/container-contents/syncState";
export type {
  DocumentCalendarBackfillProgress,
  DocumentCalendarBackfillStatus,
  DocumentSearchBackfillProgress,
  DocumentSearchBackfillStatus,
} from "../../workflows/documents";
export type {
  CancelDocumentMoveInput,
  CancelDocumentMoveResult,
  ContainerContents,
  ContainerDocumentLinkInput,
  ContainerDocumentLinks,
  ContainerInfoInput,
  CopyDocumentToContainerInput,
  CopyDocumentToContainerResult,
  DocumentInfoInput,
  EnsureDocumentCalendarIndexOptions,
  EnsureDocumentSearchIndexOptions,
  LinkDocumentToContainerInput,
  MergeDocumentSummary,
  MoveDocumentToContainerInput,
  OpenContainerDocumentInput,
  PurgeDocumentInput,
  PurgeDocumentResult,
  SetActiveDocumentContainerInput,
  UnlinkDocumentFromContainerInput,
} from "./types";

export { createContainerDocumentObjectSyncState };

export function createContainerContents(
  runtime: InternalRuntime,
): ContainerContents {
  return new ContainerContentsService(runtime);
}

interface ContainerInfoOrganizationScope {
  readonly domainScope: InternalWorkflowRuntimeInput["state"]["domainScope"];
  readonly organizationId: string;
  readonly userId: string;
}

function readyExecSql(
  runtime: InternalWorkflowRuntimeInput,
): InternalWorkflowRuntimeInput["infra"]["execSql"] | null {
  return runtime.infra.dbStatus === "ready" ? runtime.infra.execSql : null;
}

function isActiveContainerInfoOrganizationScope(
  runtime: InternalWorkflowRuntimeInput,
  scope: ContainerInfoOrganizationScope,
): boolean {
  return (
    runtime.auth.isAuthenticated &&
    runtime.auth.organizationId === scope.organizationId &&
    runtime.auth.userId === scope.userId &&
    runtime.state.domainScope === scope.domainScope
  );
}

class ContainerContentsService implements ContainerContents {
  private readonly organizationReadModels: OrganizationReadModelCoordinator;

  constructor(private readonly runtimeService: InternalRuntime) {
    this.organizationReadModels =
      createOrganizationReadModelCoordinator(runtimeService);
  }

  openTree(
    options?: ContainerContentsStoreOptions | undefined,
  ): ContainerContentsStore {
    const runtime = this.workflowRuntime();
    const store = getOrCreateContainerContentsStore(
      runtime.state.domainScope,
      runtime,
      options,
    );
    return store;
  }

  documentQueries(): ContainerDocumentQueries {
    return createContainerDocumentQueriesFromRuntime(this.workflowRuntime());
  }

  documentLinks(): ContainerDocumentLinks {
    return createContainerDocumentLinks({
      runtime: this.workflowRuntime(),
      scheduleSync: () => this.openTree().requestSync(),
    });
  }

  discoverContainerDocuments(
    containerId: string,
    options?: {
      onPendingDiscovery?: (delayMs: number) => void;
    },
  ): Promise<ReadonlyArray<DocumentSummary> | null> {
    return discoverContainerDocumentsForRuntime({
      containerId,
      ...options,
      runtimeService: this.runtimeService,
    });
  }

  pullDocumentContent(input: {
    containerId: string;
    localId: string;
    documentId?: string | null | undefined;
  }): void {
    const runtime = this.workflowRuntime();
    const store = openDocumentStore(
      runtime.state.domainScope,
      input.localId,
      createContainerContentsDocumentsRuntime(runtime, input.containerId),
      input.documentId ?? null,
    );
    store.requestRemoteSync();
  }

  loadContainerInfo(input: ContainerInfoInput): Promise<ContainerInfo> {
    const runtime = this.runtimeService.workflowInput();
    const organizationScope =
      runtime.auth.isAuthenticated &&
      runtime.auth.organizationId &&
      runtime.auth.userId
        ? {
            domainScope: runtime.state.domainScope,
            organizationId: runtime.auth.organizationId,
            userId: runtime.auth.userId,
          }
        : null;
    const cachedContainerProjection =
      input.remoteInfoMode === "always"
        ? null
        : this.openTree().getCachedContainerWriterProjection(input.containerId);
    return loadContainerInfo({
      ...input,
      apiClient: runtime.apiClient,
      containerProjection: cachedContainerProjection,
      execSql: readyExecSql(runtime),
      loadOrganizationGroups:
        input.loadOrganizationGroups ??
        (async () => {
          if (
            !organizationScope ||
            !isActiveContainerInfoOrganizationScope(
              this.runtimeService.workflowInput(),
              organizationScope,
            )
          ) {
            return [];
          }
          // Organization groups are disposable presentation data. Container
          // writer projections remain the authority for grants and access.
          const projection = await this.organizationReadModels.loadLocal(
            organizationScope.organizationId,
          );
          return isActiveContainerInfoOrganizationScope(
            this.runtimeService.workflowInput(),
            organizationScope,
          )
            ? (projection?.groups ?? [])
            : [];
        }),
      parentId: input.parentId ?? null,
    });
  }

  loadDocumentInfo(input: DocumentInfoInput): Promise<DocumentInfo> {
    const runtime = this.runtimeService.workflowInput();
    return loadDocumentInfo({
      ...input,
      apiClient: runtime.apiClient,
      execSql: readyExecSql(runtime),
      reportSecurityIncident: runtime.util.reportSecurityIncident,
    });
  }

  loadDocumentEditAttribution(
    documentId: string,
  ): ReturnType<ContainerContents["loadDocumentEditAttribution"]> {
    const runtime = this.runtimeService.workflowInput();
    return loadReaderDocumentEditAttribution({
      apiClient: runtime.apiClient,
      documentId,
      execSql: readyExecSql(runtime),
    });
  }

  loadDocumentAttributionRanges(
    input: DocumentAttributionRangesInput,
  ): Promise<DocumentAttributionRangesPage> {
    const runtime = this.runtimeService.workflowInput();
    return loadDocumentAttributionRanges({
      apiClient: runtime.apiClient,
      execSql: readyExecSql(runtime),
      query: input,
    });
  }

  listBlobInfo(input: BlobInfoInput = {}): Promise<BlobInfoList> {
    const runtime = this.runtimeService.workflowInput();
    return listBlobInfo({
      ...input,
      execSql: readyExecSql(runtime),
    });
  }

  ensureDocumentCalendarIndex(
    options?: EnsureDocumentCalendarIndexOptions | undefined,
  ): Promise<DocumentCalendarBackfillStatus> {
    const runtime = this.runtimeService.workflowInput();
    const execSql = readyExecSql(runtime);
    if (!execSql) {
      return Promise.resolve({
        aborted: false,
        indexedCount: 0,
        indexedThisRun: 0,
        totalCount: 0,
      });
    }
    return backfillDocumentCalendarIndex(execSql, {
      ...options,
      documentProjectors: runtime.infra.documentProjectors,
    });
  }

  listCalendarSources(
    input: ListCalendarSourcesInput,
  ): Promise<ListCalendarSourcesResult> {
    const runtime = this.runtimeService.workflowInput();
    return listLocalCalendarSources({
      ...input,
      execSql: readyExecSql(runtime),
    });
  }

  queryCalendarItems(
    input: QueryCalendarItemsInput,
  ): Promise<QueryCalendarItemsResult> {
    const runtime = this.runtimeService.workflowInput();
    return queryLocalCalendarItems({
      ...input,
      execSql: readyExecSql(runtime),
    });
  }

  searchCalendarItems(
    input: SearchCalendarItemsInput,
  ): Promise<SearchCalendarItemsResult> {
    const runtime = this.runtimeService.workflowInput();
    return searchLocalCalendarItems({
      ...input,
      execSql: readyExecSql(runtime),
    });
  }

  async ensureDocumentSearchIndex(
    options?: EnsureDocumentSearchIndexOptions | undefined,
  ): Promise<DocumentSearchBackfillStatus> {
    const runtime = this.runtimeService.workflowInput();
    const execSql = readyExecSql(runtime);
    if (!execSql) {
      return {
        aborted: false,
        indexedCount: 0,
        indexedThisRun: 0,
        totalCount: 0,
      };
    }
    if (!options?.signal?.aborted) {
      await syncContainerSearchIndex(execSql, {
        fresh: options?.fresh,
        signal: options?.signal,
      });
    }
    return backfillDocumentSearchIndex(execSql, {
      ...options,
      documentProjectors: runtime.infra.documentProjectors,
    });
  }

  searchDocuments(input: DocumentSearchInput): Promise<DocumentSearchResult> {
    const runtime = this.runtimeService.workflowInput();
    return searchLocalDocuments({
      ...input,
      execSql: readyExecSql(runtime),
    });
  }

  workflowRuntime(): ContainerContentsStoreWorkflowRuntime {
    return createStoreRuntime(this.runtimeService);
  }
}
