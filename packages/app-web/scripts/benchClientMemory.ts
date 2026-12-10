export interface WorkerLifecycleReply {
  readonly kind: string;
  readonly tableCount?: number;
}

export function readWorkerLifecycleKind(
  data: unknown,
): WorkerLifecycleReply | null {
  if (
    typeof data !== "object" ||
    data === null ||
    Reflect.get(data, "ok") !== true
  ) {
    return null;
  }
  const payload = Reflect.get(data, "payload");
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const kind = Reflect.get(payload, "kind");
  if (typeof kind !== "string") {
    return null;
  }
  if (kind === "migrated") {
    const result = Reflect.get(payload, "result");
    const tableCount =
      typeof result === "object" && result !== null
        ? Reflect.get(result, "tableCount")
        : undefined;
    return typeof tableCount === "number" ? { kind, tableCount } : { kind };
  }
  return { kind };
}

export interface WorkerMemoryProbePayload {
  readonly wasmLinearMemoryBytes: number | null;
  readonly wasmMemoryCount: number | null;
  readonly workerJsHeapUsedBytes: number | null;
  readonly workerJsHeapTotalBytes: number | null;
}

export interface BrowserMemorySnapshot extends WorkerMemoryProbePayload {
  readonly pageJsHeapUsedBytes: number | null;
  readonly pageJsHeapTotalBytes: number | null;
}

export function readPageJsHeap(): {
  readonly used: number | null;
  readonly total: number | null;
} {
  const mem = Reflect.get(performance, "memory") as
    | { readonly usedJSHeapSize?: unknown; readonly totalJSHeapSize?: unknown }
    | undefined;
  return {
    used: typeof mem?.usedJSHeapSize === "number" ? mem.usedJSHeapSize : null,
    total:
      typeof mem?.totalJSHeapSize === "number" ? mem.totalJSHeapSize : null,
  };
}

export function probeWorkerMemory(
  worker: Worker | null,
): Promise<WorkerMemoryProbePayload> {
  if (!worker) {
    return Promise.resolve({
      wasmLinearMemoryBytes: null,
      wasmMemoryCount: null,
      workerJsHeapUsedBytes: null,
      workerJsHeapTotalBytes: null,
    });
  }
  const requestId = `mem-${crypto.randomUUID()}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      worker.removeEventListener("message", onMessage);
      reject(new Error("Timed out waiting for worker memory probe response."));
    }, 5_000);
    const onMessage = (event: MessageEvent<unknown>) => {
      const data = event.data;
      if (
        typeof data !== "object" ||
        data === null ||
        Reflect.get(data, "__tearleadsBenchProbeResult") !== true ||
        Reflect.get(data, "requestId") !== requestId
      ) {
        return;
      }
      clearTimeout(timer);
      worker.removeEventListener("message", onMessage);
      const numOrNull = (key: string): number | null => {
        const value = Reflect.get(data, key);
        return typeof value === "number" && Number.isFinite(value)
          ? value
          : null;
      };
      resolve({
        wasmLinearMemoryBytes: numOrNull("wasmLinearMemoryBytes"),
        wasmMemoryCount: numOrNull("wasmMemoryCount"),
        workerJsHeapUsedBytes: numOrNull("workerJsHeapUsedBytes"),
        workerJsHeapTotalBytes: numOrNull("workerJsHeapTotalBytes"),
      });
    };
    worker.addEventListener("message", onMessage);
    worker.postMessage({ __tearleadsBenchProbe: "memory", requestId });
  });
}

export async function measureOps(
  count: number,
  fn: (index: number) => Promise<void>,
): Promise<number[]> {
  const samples: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const start = performance.now();
    await fn(i);
    samples.push(performance.now() - start);
  }
  return samples;
}

/**
 * Measures `totalOps` invocations in batches of `batchSize`, returning per-op
 * latency samples (`batchMs / batchSize`). Batching overcomes Firefox and
 * WebKit's 1 ms `performance.now()` timer coarsening for sub-millisecond reads.
 */
export async function measureBatchedOps(
  totalOps: number,
  batchSize: number,
  fn: (index: number) => Promise<void>,
): Promise<number[]> {
  const effectiveBatch = Math.max(1, Math.min(batchSize, totalOps));
  const samples: number[] = [];
  let opIndex = 0;
  while (opIndex < totalOps) {
    const count = Math.min(effectiveBatch, totalOps - opIndex);
    const start = performance.now();
    for (let j = 0; j < count; j += 1) {
      await fn(opIndex + j);
    }
    const elapsedMs = performance.now() - start;
    samples.push(elapsedMs / count);
    opIndex += count;
  }
  return samples;
}
