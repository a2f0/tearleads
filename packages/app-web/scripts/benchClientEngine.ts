import {
  type CoLocatedRustDedicatedWorker,
  type CreateBrowserRustEngineCoordinatorOptions,
  createBrowserRustEngineCoordinator,
} from "@tearleads/client-sdk/sqlite";
import {
  type BrowserMemorySnapshot,
  measureBatchedOps,
  measureOps,
  probeWorkerMemory,
  readPageJsHeap,
  readWorkerLifecycleKind,
} from "./benchClientMemory";

interface EngineColdInitParams {
  readonly dbName: string;
  readonly scopeKey: string;
  readonly key: string;
  readonly runtimePeerSeed: string;
  readonly workerUrl: string;
}

interface EngineWorkloadParams extends EngineColdInitParams {
  readonly seedDocuments: number;
  readonly warmupOps: number;
  readonly queryOps: number;
  readonly txOps: number;
  readonly probeMemory: boolean;
}

type BrowserWorkerCtor = NonNullable<
  CreateBrowserRustEngineCoordinatorOptions["workerConstructor"]
>;

const QUERY_BATCH_SIZE = 20;
const INIT_TIMEOUT_MS = 30_000;

function createMigratedWaiter(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly clear: () => void;
} {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<void>((res, rej) => {
    resolve = () => {
      if (timer !== undefined) clearTimeout(timer);
      res();
    };
    reject = (error: Error) => {
      if (timer !== undefined) clearTimeout(timer);
      rej(error);
    };
    timer = setTimeout(() => {
      rej(
        new Error(
          `Timed out waiting ${INIT_TIMEOUT_MS}ms for engine worker open/migrate replies`,
        ),
      );
    }, INIT_TIMEOUT_MS);
  });
  return {
    clear: () => {
      if (timer !== undefined) clearTimeout(timer);
    },
    promise,
    reject,
    resolve,
  };
}

function createObservedWorkerConstructor(handlers: {
  readonly onCreated: (worker: Worker) => void;
  readonly onMessage: (data: unknown) => void;
}): BrowserWorkerCtor {
  return class ObservedEngineWorker implements CoLocatedRustDedicatedWorker {
    private readonly inner: Worker;

    constructor(scriptURL: string | URL, options?: WorkerOptions) {
      const worker = new Worker(scriptURL, options);
      this.inner = worker;
      handlers.onCreated(worker);
      worker.addEventListener("message", (event) => {
        handlers.onMessage(event.data);
      });
    }

    postMessage(message: unknown, transfer?: Transferable[]): void {
      if (transfer !== undefined) {
        this.inner.postMessage(message, transfer);
      } else {
        this.inner.postMessage(message);
      }
    }

    addEventListener(
      type: "message" | "error",
      listener:
        | ((event: MessageEvent<unknown>) => void)
        | ((event: Event) => void),
    ): void {
      if (type === "message") {
        this.inner.addEventListener(
          type,
          listener as (event: MessageEvent<unknown>) => void,
        );
      } else {
        this.inner.addEventListener(type, listener as (event: Event) => void);
      }
    }

    removeEventListener(
      type: "message" | "error",
      listener:
        | ((event: MessageEvent<unknown>) => void)
        | ((event: Event) => void),
    ): void {
      if (type === "message") {
        this.inner.removeEventListener(
          type,
          listener as (event: MessageEvent<unknown>) => void,
        );
      } else {
        this.inner.removeEventListener(
          type,
          listener as (event: Event) => void,
        );
      }
    }

    terminate(): void {
      this.inner.terminate();
    }
  };
}

async function teardownCoordinator(
  coordinator: ReturnType<typeof createBrowserRustEngineCoordinator>,
): Promise<void> {
  try {
    await coordinator.deleteDatabase();
  } finally {
    await coordinator.close().catch(() => undefined);
  }
}

async function openAndMigrateEngine(params: EngineColdInitParams): Promise<{
  readonly coordinator: ReturnType<typeof createBrowserRustEngineCoordinator>;
  readonly getWorker: () => Worker | null;
  readonly openMs: number;
  readonly migrateMs: number;
  readonly totalMs: number;
  readonly tableCount: number;
}> {
  let capturedWorker: Worker | null = null;
  let openedAt: number | null = null;
  let migratedAt: number | null = null;
  const waiter = createMigratedWaiter();

  const workerConstructor = createObservedWorkerConstructor({
    onCreated(worker) {
      capturedWorker = worker;
    },
    onMessage(data) {
      const lifecycle = readWorkerLifecycleKind(data);
      if (!lifecycle) return;
      if (lifecycle.kind === "opened" && openedAt === null) {
        openedAt = performance.now();
      } else if (
        lifecycle.kind === "rawProto" &&
        openedAt !== null &&
        migratedAt === null
      ) {
        // The first frame the worker answers is the `MigrateSchema` reply.
        migratedAt = performance.now();
        waiter.resolve();
      }
    },
  });

  // CoLocatedRustWorkerClient automatically runs `open` followed by
  // `migrateSchema` once leader election succeeds; observing those exact two
  // worker replies times both phases. The migrate reply is an encoded frame,
  // so the table count is read afterwards, outside the timed window.
  const coldStart = performance.now();
  const coordinator = createBrowserRustEngineCoordinator({
    onStateChange(next) {
      if (next.status === "failed") {
        waiter.reject(new Error(`Rust engine worker failed: ${next.reason}`));
      }
    },
    openOptions: {
      cipher: "chacha20",
      dbName: params.dbName,
      key: params.key,
      persistence: "opfs-sahpool",
      runtimePeerSeed: params.runtimePeerSeed,
      scopeKey: params.scopeKey,
    },
    tabId: `bench-engine-${crypto.randomUUID().slice(0, 8)}`,
    workerConstructor,
    workerUrl: params.workerUrl,
  });

  let tableCount = 0;
  try {
    coordinator.start();
    await waiter.promise;
    const version = await coordinator.execute({ method: "version" });
    tableCount = version.kind === "version" ? version.version.tableCount : 0;
  } catch (error) {
    waiter.clear();
    await coordinator.close().catch(() => undefined);
    throw error;
  }

  const endAt = migratedAt ?? performance.now();
  const midAt = openedAt ?? endAt;
  return {
    coordinator,
    getWorker: () => capturedWorker,
    openMs: Math.max(0, midAt - coldStart),
    migrateMs: Math.max(0, endAt - midAt),
    totalMs: Math.max(0, endAt - coldStart),
    tableCount,
  };
}

async function runColdInit(params: EngineColdInitParams) {
  const { coordinator, openMs, migrateMs, totalMs, tableCount } =
    await openAndMigrateEngine(params);
  try {
    return {
      openMs,
      migrateMs,
      totalMs,
      tableCount,
    };
  } finally {
    await teardownCoordinator(coordinator);
  }
}

async function seedAndWarmupEngine(
  coordinator: ReturnType<typeof createBrowserRustEngineCoordinator>,
  containerId: string,
  organizationId: string,
  params: EngineWorkloadParams,
): Promise<string[]> {
  const upserted = await coordinator.execute({
    method: "upsertContainer",
    params: {
      displayName: "Benchmark Workspace",
      id: containerId,
      organizationId,
    },
  });
  if (upserted.kind !== "containerUpserted") {
    throw new Error(`Unexpected upsertContainer result: ${upserted.kind}`);
  }

  const docIds: string[] = [];
  for (let i = 0; i < params.seedDocuments; i += 1) {
    const localId = `doc-bench-${String(i).padStart(3, "0")}`;
    docIds.push(localId);
    const saved = await coordinator.execute({
      method: "saveDocument",
      params: {
        containerId,
        documentKind: "note",
        fields: { title: `Benchmark Note ${i}` },
        localId,
        organizationId,
        text: `Cross-browser benchmark payload number ${i} with searchable keyword alpha-token.`,
      },
    });
    if (saved.kind !== "documentSaved") {
      throw new Error(`Unexpected saveDocument result: ${saved.kind}`);
    }
  }

  for (let i = 0; i < params.warmupOps; i += 1) {
    const targetId = docIds[i % docIds.length] ?? "doc-bench-000";
    await coordinator.execute({ method: "getContainer", containerId });
    await coordinator.execute({ method: "listDocuments", containerId });
    await coordinator.execute({ method: "readDocument", localId: targetId });
    await coordinator.execute({
      method: "searchDocuments",
      query: "alpha-token",
      limit: 25,
    });
    await coordinator.execute({
      method: "saveDocument",
      params: {
        containerId,
        documentKind: "note",
        fields: { title: `Warmup Note ${i}` },
        localId: targetId,
        organizationId,
        text: `Warmup update ${i} with searchable keyword alpha-token.`,
      },
    });
  }
  return docIds;
}

async function measureEngineQueries(
  coordinator: ReturnType<typeof createBrowserRustEngineCoordinator>,
  containerId: string,
  docIds: readonly string[],
  params: EngineWorkloadParams,
) {
  const indexedLookup = await measureBatchedOps(
    params.queryOps,
    QUERY_BATCH_SIZE,
    async () => {
      const res = await coordinator.execute({
        method: "getContainer",
        containerId,
      });
      if (res.kind !== "container" || !res.container) {
        throw new Error("getContainer returned empty result");
      }
    },
  );
  const listDocuments = await measureBatchedOps(
    params.queryOps,
    QUERY_BATCH_SIZE,
    async () => {
      const res = await coordinator.execute({
        method: "listDocuments",
        containerId,
      });
      if (
        res.kind !== "documents" ||
        res.documents.length < params.seedDocuments
      ) {
        throw new Error("listDocuments returned fewer rows than seeded");
      }
    },
  );
  const searchDocuments = await measureBatchedOps(
    params.queryOps,
    QUERY_BATCH_SIZE,
    async () => {
      const res = await coordinator.execute({
        method: "searchDocuments",
        query: "alpha-token",
        limit: 25,
      });
      if (res.kind !== "searchResults" || res.localIds.length === 0) {
        throw new Error("searchDocuments returned no matches");
      }
    },
  );
  const readDocument = await measureBatchedOps(
    params.queryOps,
    QUERY_BATCH_SIZE,
    async (i) => {
      const targetId = docIds[i % docIds.length] ?? "doc-bench-000";
      const res = await coordinator.execute({
        method: "readDocument",
        localId: targetId,
      });
      if (res.kind !== "documentRead" || res.document.localId !== targetId) {
        throw new Error("readDocument returned unexpected document");
      }
    },
  );
  return { indexedLookup, listDocuments, searchDocuments, readDocument };
}

async function runWorkload(params: EngineWorkloadParams) {
  const { coordinator } = await openAndMigrateEngine(params);
  const containerId = "ctr-bench-root";
  const organizationId = "org-bench";

  try {
    const docIds = await seedAndWarmupEngine(
      coordinator,
      containerId,
      organizationId,
      params,
    );
    const queries = await measureEngineQueries(
      coordinator,
      containerId,
      docIds,
      params,
    );
    const saveDocumentTx = await measureOps(params.txOps, async (i) => {
      const targetId = docIds[i % docIds.length] ?? "doc-bench-000";
      const res = await coordinator.execute({
        method: "saveDocument",
        params: {
          containerId,
          documentKind: "note",
          fields: { title: `Updated Benchmark Note ${i}` },
          localId: targetId,
          organizationId,
          text: `Transaction revision ${i} for ${targetId} with searchable keyword alpha-token.`,
        },
      });
      if (res.kind !== "documentSaved") {
        throw new Error("saveDocument returned unexpected result");
      }
    });

    return { ...queries, saveDocumentTx };
  } finally {
    await teardownCoordinator(coordinator);
  }
}

let activeMemoryCleanup: (() => Promise<void>) | null = null;

async function runMemoryPass(
  params: EngineWorkloadParams,
): Promise<BrowserMemorySnapshot> {
  if (activeMemoryCleanup) {
    await activeMemoryCleanup();
    activeMemoryCleanup = null;
  }
  const { coordinator, getWorker } = await openAndMigrateEngine(params);
  activeMemoryCleanup = () => teardownCoordinator(coordinator);
  const containerId = "ctr-bench-root";
  const organizationId = "org-bench";
  try {
    await coordinator.execute({
      method: "upsertContainer",
      params: {
        displayName: "Benchmark Workspace",
        id: containerId,
        organizationId,
      },
    });
    for (let i = 0; i < params.seedDocuments; i += 1) {
      await coordinator.execute({
        method: "saveDocument",
        params: {
          containerId,
          documentKind: "note",
          fields: { title: `Memory Note ${i}` },
          localId: `doc-mem-${String(i).padStart(3, "0")}`,
          organizationId,
          text: `Memory footprint payload ${i} with searchable keyword alpha-token.`,
        },
      });
    }
    await coordinator.execute({ method: "listDocuments", containerId });
    await coordinator.execute({
      method: "readDocument",
      localId: "doc-mem-000",
    });
    await coordinator.execute({
      method: "searchDocuments",
      query: "alpha-token",
      limit: 25,
    });

    const workerMem = await probeWorkerMemory(getWorker());
    const pageMem = readPageJsHeap();
    return {
      ...workerMem,
      pageJsHeapUsedBytes: pageMem.used,
      pageJsHeapTotalBytes: pageMem.total,
    };
  } catch (error) {
    const cleanup = activeMemoryCleanup;
    activeMemoryCleanup = null;
    await cleanup?.().catch(() => undefined);
    throw error;
  }
}

async function cleanupMemoryPass(): Promise<void> {
  const cleanup = activeMemoryCleanup;
  activeMemoryCleanup = null;
  if (cleanup) {
    await cleanup();
  }
}

Reflect.set(globalThis, "__tearleadsEngineBench", {
  cleanupMemoryPass,
  runColdInit,
  runMemoryPass,
  runWorkload,
});
document.querySelector("output")?.replaceChildren("Engine benchmark ready");
