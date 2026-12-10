import {
  type CoLocatedRustDedicatedWorker,
  createBrowserRustEngineCoordinator,
} from "@tearleads/client-sdk/sqlite";
import {
  type BrowserMemorySnapshot,
  measureBatchedOps,
  measureOps,
  probeWorkerMemory,
  readPageJsHeap,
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

async function openAndMigrateEngine(
  params: EngineColdInitParams,
  captureWorker: boolean,
): Promise<{
  readonly coordinator: ReturnType<typeof createBrowserRustEngineCoordinator>;
  readonly getWorker: () => Worker | null;
  readonly openMs: number;
  readonly migrateMs: number;
  readonly tableCount: number;
}> {
  let capturedWorker: Worker | null = null;
  const workerConstructor = captureWorker
    ? (class extends Worker {
        constructor(url: string | URL, opts?: WorkerOptions) {
          super(url, opts);
          capturedWorker = this;
        }
      } as unknown as new (
        scriptURL: string | URL,
        options?: WorkerOptions,
      ) => CoLocatedRustDedicatedWorker)
    : undefined;

  const openStart = performance.now();
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const coordinator = createBrowserRustEngineCoordinator({
    onStateChange(next) {
      if (next.status === "leader") {
        resolveReady();
      } else if (next.status === "failed") {
        rejectReady(new Error(`Rust engine worker failed: ${next.reason}`));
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
    workerUrl: params.workerUrl,
    ...(workerConstructor ? { workerConstructor } : {}),
  });
  coordinator.start();
  await readyPromise;
  // Wait for the worker to actually finish spawning, compiling WASM, opening
  // OPFS-SAHPool SQLite + OPFS blobs, and answering its first command so
  // openMs reflects true worker+WASM+OPFS readiness (not just Web Lock grant).
  const versionRes = await coordinator.execute({ method: "version" });
  if (versionRes.kind !== "version") {
    throw new Error(`Unexpected version result: ${versionRes.kind}`);
  }
  const openMs = performance.now() - openStart;

  const migrateStart = performance.now();
  const migrated = await coordinator.execute({ method: "migrateSchema" });
  const migrateMs = performance.now() - migrateStart;
  if (migrated.kind !== "migrated") {
    throw new Error(`Unexpected migrateSchema result: ${migrated.kind}`);
  }
  return {
    coordinator,
    getWorker: () => capturedWorker,
    openMs,
    migrateMs,
    tableCount: migrated.result.tableCount,
  };
}

async function runColdInit(params: EngineColdInitParams) {
  const { coordinator, openMs, migrateMs, tableCount } =
    await openAndMigrateEngine(params, false);
  try {
    return {
      openMs,
      migrateMs,
      totalMs: openMs + migrateMs,
      tableCount,
    };
  } finally {
    await coordinator.deleteDatabase();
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
  const queryBatchSize = 5;
  const indexedLookup = await measureBatchedOps(
    params.queryOps,
    queryBatchSize,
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
    queryBatchSize,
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
    queryBatchSize,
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
    queryBatchSize,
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
  const { coordinator } = await openAndMigrateEngine(params, false);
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
    await coordinator.deleteDatabase();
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
  const { coordinator, getWorker } = await openAndMigrateEngine(params, true);
  activeMemoryCleanup = async () => {
    await coordinator.deleteDatabase();
  };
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
