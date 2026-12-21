import {
  type ContainerContents,
  type ContainerContentsStore,
  type ContainerInfo,
  DEFAULT_DOCUMENT_ID,
  type DeviceFirst,
  type DocumentHistory,
  type DocumentInfo,
  type DocumentStore,
  type DocumentSummary,
  type Documents,
  type LocalProjectionSnapshot,
  type Tearleads,
} from "@tearleads/client-sdk";
import {
  createEngineDocumentLinks,
  createEngineDocumentQueries,
  getOrCreateEngineContainerContentsStore,
  getOrCreateEngineDocumentStore,
  listEngineAllDocuments,
  loadEngineDocumentSummary,
  openEngineDocumentHistory,
  withEngineWorkflowInfraOverlay,
} from "@tearleads/client-sdk/engine-workflows";
import {
  hydrateEngineDocumentBlame,
  loadEngineLocalDocumentInfo,
  loadVoidFilteredEditAttribution,
  preloadAllHistoryStops,
  readFinalVoidUpdateIds,
  verifyHistoryViaEngine,
} from "./engineDeviceAttribution";
import {
  flushEngineSyncControl,
  waitForDiscoveryQuiet,
  waitForEngineIdle,
} from "./engineDeviceSyncControl";
import type { EngineAuthFacadeDeps } from "./engineDeviceTypes";

const EMPTY_DOC_MAP: ReadonlyMap<
  string,
  ReadonlyArray<DocumentSummary>
> = new Map();
const EMPTY_LINKS_MAP: ReadonlyMap<string, ReadonlyArray<string>> = new Map();

export interface EngineDataFacades {
  readonly containerContents: ContainerContents;
  readonly deviceFirst: DeviceFirst;
  readonly disposeOpenHandles: () => void;
  readonly documents: Documents;
}

async function loadEngineDocumentInfoWithAttribution(
  deps: EngineAuthFacadeDeps,
  input: Parameters<ContainerContents["loadDocumentInfo"]>[0],
): Promise<DocumentInfo> {
  const { engine, shell } = deps;
  const summary = await loadEngineDocumentSummary(engine, input.localId);
  const documentId = summary?.documentId ?? null;
  if (documentId) {
    shell.containerContents
      .workflowRuntime()
      .apiClient.evictDocumentWriterProjection?.(documentId);
  }
  const voidCount = documentId
    ? readFinalVoidUpdateIds(deps, documentId).size
    : 0;
  const localDocumentInfo =
    input.localDocumentInfo ??
    (await loadEngineLocalDocumentInfo(engine, input.localId, voidCount));
  const base = await shell.containerContents.loadDocumentInfo({
    ...input,
    localDocumentInfo,
  });
  let info = base;
  if (documentId && base.remoteInfo) {
    const apiClient = shell.containerContents.workflowRuntime().apiClient;
    const filtered = await loadVoidFilteredEditAttribution(
      deps,
      apiClient,
      documentId,
    );
    if (filtered) {
      info = {
        ...base,
        remoteInfo: {
          ...base.remoteInfo,
          attributionSegments: filtered.segments,
          attributionStatus: filtered.truncated ? "truncated" : "available",
        },
      };
    }
  }
  return hydrateEngineDocumentBlame(engine, input.localId, info);
}

function createContainerContentsFacade(
  deps: EngineAuthFacadeDeps,
  sdkProxy: () => Tearleads,
  readyOverlay: () => {
    readonly blobStore: Tearleads["blobs"]["store"];
    readonly dbStatus: "ready";
    readonly execSql: ReturnType<
      Tearleads["containerContents"]["workflowRuntime"]
    >["infra"]["execSql"];
  },
  buildContainerRuntime: () => ReturnType<
    Tearleads["containerContents"]["workflowRuntime"]
  >,
  openTree: () => ContainerContentsStore,
): ContainerContents {
  const { engine, shell } = deps;
  return {
    ...shell.containerContents,
    async discoverContainerDocuments(containerId): Promise<DocumentSummary[]> {
      await engine
        .dispatch({ containerId, method: "syncNow" })
        .catch(() => undefined);
      await waitForDiscoveryQuiet(engine, 15_000);
      return listEngineAllDocuments(engine, { containerId });
    },
    documentLinks() {
      const links = createEngineDocumentLinks(engine, shell, readyOverlay());
      const evictDoc = (documentId: string | null | undefined) => {
        if (!documentId) return;
        shell.containerContents
          .workflowRuntime()
          .apiClient.evictDocumentWriterProjection?.(documentId);
      };
      return {
        ...links,
        async linkDocumentToContainer(input) {
          const result = await links.linkDocumentToContainer(input);
          evictDoc(input.note.documentId);
          return result;
        },
        async moveDocumentToContainer(input) {
          const result = await links.moveDocumentToContainer(input);
          evictDoc(input.note.documentId);
          return result;
        },
        async unlinkDocumentFromContainer(input) {
          const result = await links.unlinkDocumentFromContainer(input);
          evictDoc(input.note.documentId);
          return result;
        },
      };
    },
    documentQueries() {
      return createEngineDocumentQueries(
        engine,
        shell.containerContents.documentQueries(),
      );
    },
    loadContainerInfo(input): Promise<ContainerInfo> {
      return shell.containerContents.loadContainerInfo({
        ...input,
        loadOrganizationGroups:
          input.loadOrganizationGroups ??
          (async () => {
            const dir =
              await sdkProxy().organizations.loadLocalDirectoryAndGroups();
            return dir?.groups ?? [];
          }),
      });
    },
    async loadDocumentAttributionRanges(query) {
      const apiClient = shell.containerContents.workflowRuntime().apiClient;
      const page = await apiClient.listDocumentEditAttributionRanges(
        query.documentId,
        {
          cursor: query.cursor,
          expectedRevision: query.expectedRevision,
          limit: query.limit,
        },
      );
      if (!page || page.documentId !== query.documentId) {
        throw new Error(
          `Edit attribution ranges were unavailable for document ${query.documentId}.`,
        );
      }
      const voids = readFinalVoidUpdateIds(deps, query.documentId);
      const items =
        voids.size === 0
          ? page.items
          : page.items.filter((range) => !voids.has(range.updateId));
      return { ...page, items, voidUpdateIds: [...voids] };
    },
    loadDocumentEditAttribution(documentId) {
      const apiClient = shell.containerContents.workflowRuntime().apiClient;
      return loadVoidFilteredEditAttribution(deps, apiClient, documentId);
    },
    loadDocumentInfo(input): Promise<DocumentInfo> {
      return loadEngineDocumentInfoWithAttribution(deps, input);
    },
    openTree,
    workflowRuntime() {
      return buildContainerRuntime();
    },
  };
}

function buildEngineOpenDocumentOptions(
  openInput: Parameters<Documents["open"]>[0],
  openOptions: Parameters<Documents["open"]>[1],
): Parameters<typeof getOrCreateEngineDocumentStore>[3] {
  const opts: Record<string, unknown> = {};
  const entries: ReadonlyArray<readonly [string, unknown]> = [
    ["containerId", openInput?.containerId],
    ["createIfMissing", openOptions?.createIfMissing],
    ["documentId", openInput?.documentId],
    ["initialDocumentKind", openInput?.initialDocumentKind],
    ["initialRows", openInput?.initialRows],
    ["initialStructuredFields", openInput?.initialStructuredFields],
    ["initialText", openInput?.initialText],
    ["remoteSyncMode", openOptions?.remoteSyncMode],
  ];
  for (const [key, value] of entries) {
    if (value !== undefined) opts[key] = value;
  }
  return opts;
}

function createDocumentsFacade(
  deps: EngineAuthFacadeDeps,
  sdkProxy: () => Tearleads,
  buildDocumentRuntime: (
    containerId?: string | null,
  ) => ReturnType<Tearleads["documents"]["workflowRuntime"]>,
  docStoresByLocalId: Map<string, DocumentStore>,
  openCleanups: Array<() => void>,
): Documents {
  const { engine, origin, shell } = deps;
  return {
    ...shell.documents,
    async findLocalIdByDocumentId(documentId) {
      const docs = await listEngineAllDocuments(engine);
      return docs.find((doc) => doc.documentId === documentId)?.id ?? null;
    },
    async list(input) {
      const rows = await listEngineAllDocuments(engine, {
        ...(input?.documentKind !== undefined
          ? { documentKind: input.documentKind }
          : {}),
        ...(input?.limit !== undefined ? { limit: input.limit } : {}),
        ...(input?.offset !== undefined ? { offset: input.offset } : {}),
      });
      return { rows, totalCount: rows.length };
    },
    open(openInput, openOptions) {
      const localId = openInput?.localId ?? DEFAULT_DOCUMENT_ID;
      const existing = docStoresByLocalId.get(localId);
      const runtime =
        openOptions?.workflowRuntime ??
        buildDocumentRuntime(openInput?.containerId ?? null);
      const store = getOrCreateEngineDocumentStore(
        engine,
        localId,
        runtime,
        buildEngineOpenDocumentOptions(openInput, openOptions),
      );
      if (!existing) {
        docStoresByLocalId.set(localId, store);
        openCleanups.push(store.retainSession());
      } else if (!openOptions?.deferRuntimeUpdate) {
        store.updateRuntime(runtime);
      }
      return store;
    },
    async openHistory(localId): Promise<DocumentHistory | null> {
      const { history } = await openEngineDocumentHistory(engine, localId);
      return history ? preloadAllHistoryStops(history) : null;
    },
    verifyHistory(localId, options) {
      return verifyHistoryViaEngine(
        engine,
        origin,
        sdkProxy(),
        localId,
        options?.signal,
      );
    },
    workflowRuntime(containerId) {
      return buildDocumentRuntime(containerId);
    },
  };
}

function createDeviceFirstFacade(
  deps: EngineAuthFacadeDeps,
  openTree: () => ContainerContentsStore,
): DeviceFirst {
  const { engine, shell } = deps;
  return {
    dispose() {
      shell.deviceFirst.dispose();
    },
    open() {
      const containerStore = openTree();
      const idle = shell.deviceFirst.open();
      const triggerSync = async () => {
        await engine.dispatch({ method: "syncNow" }).catch(() => undefined);
        await waitForEngineIdle(engine, 15_000);
      };
      return {
        containerStore,
        documentIndexes: idle.documentIndexes,
        reconciler: {
          ...idle.reconciler,
          catchUpNow: triggerSync,
          reconcileAcknowledgedConnection: triggerSync,
          reconcileNow: triggerSync,
          reconcileRootContainersNow: triggerSync,
        },
        view: {
          getSnapshot(): LocalProjectionSnapshot {
            const snap = containerStore.getSnapshot();
            return {
              containers: snap.nodes,
              documentSummariesByContainerId: EMPTY_DOC_MAP,
              linkedContainerIdsByDocumentId: EMPTY_LINKS_MAP,
              ready: snap.ready,
            };
          },
          setActiveContainer() {
            // Engine slices track all containers for the active organization.
          },
          subscribe(listener) {
            return containerStore.subscribe(listener);
          },
          updateRuntime(nextRuntime) {
            containerStore.updateRuntime(nextRuntime);
            if (nextRuntime.auth.isAuthenticated && nextRuntime.state.online) {
              void flushEngineSyncControl(engine).then(() => {
                void engine
                  .dispatch({ method: "syncNow" })
                  .catch(() => undefined);
              });
            }
          },
        },
      };
    },
  };
}

export function createEngineDataFacades(
  deps: EngineAuthFacadeDeps,
  sdkProxy: () => Tearleads,
): EngineDataFacades {
  const { engine, origin, shell } = deps;
  const openCleanups: Array<() => void> = [];
  const docStoresByLocalId = new Map<string, DocumentStore>();
  let cachedTree: ContainerContentsStore | null = null;

  const readyOverlay = () => ({
    blobStore: sdkProxy().blobs.store,
    dbStatus: "ready" as const,
    execSql: shell.containerContents.workflowRuntime().infra.execSql,
  });
  const buildContainerRuntime = () => ({
    ...withEngineWorkflowInfraOverlay(
      shell.containerContents.workflowRuntime(),
      readyOverlay(),
    ),
    crypto: sdkProxy().runtime.input().crypto,
  });
  const buildDocumentRuntime = (containerId?: string | null) => ({
    ...withEngineWorkflowInfraOverlay(
      shell.documents.workflowRuntime(containerId),
      readyOverlay(),
    ),
    crypto: sdkProxy().runtime.input().crypto,
  });
  const openTree = (): ContainerContentsStore => {
    if (!cachedTree) {
      const base = getOrCreateEngineContainerContentsStore(
        engine,
        buildContainerRuntime(),
        origin,
      );
      openCleanups.push(base.subscribe(() => {}));
      const store: ContainerContentsStore = {
        ...base,
        async ensureSystemContainer(systemSlot, name, options) {
          const rootId = shell.session.documentContainerId;
          if (
            !options?.deferRemoteSync &&
            shell.session.isAuthenticated &&
            shell.network.online &&
            (!rootId || !base.getSnapshot().nodes.some((n) => n.id === rootId))
          ) {
            await base.refresh().catch(() => false);
            await waitForEngineIdle(engine).catch(() => undefined);
            await base.refreshLocalContainers().catch(() => undefined);
            base.updateRuntime(buildContainerRuntime());
          }
          return base.ensureSystemContainer(systemSlot, name, options);
        },
      };
      cachedTree = store;
    }
    cachedTree.updateRuntime(buildContainerRuntime());
    return cachedTree;
  };

  return {
    containerContents: createContainerContentsFacade(
      deps,
      sdkProxy,
      readyOverlay,
      buildContainerRuntime,
      openTree,
    ),
    deviceFirst: createDeviceFirstFacade(deps, openTree),
    disposeOpenHandles() {
      for (const cleanup of openCleanups.splice(0)) {
        cleanup();
      }
      docStoresByLocalId.clear();
      cachedTree = null;
    },
    documents: createDocumentsFacade(
      deps,
      sdkProxy,
      buildDocumentRuntime,
      docStoresByLocalId,
      openCleanups,
    ),
  };
}
