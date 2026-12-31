import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { ArtifactSizePaths } from "./benchmarkEngineWorkerReport";

export interface BenchmarkServerHandle {
  readonly baseURL: string;
  readonly assetPaths: ArtifactSizePaths;
  readonly stop: () => void;
}

const MEMORY_PROBE_WORKER_PRELUDE = `(() => {
  const tracked = new Set();
  const OrigMemory = WebAssembly.Memory;
  const OrigInstance = WebAssembly.Instance;
  const origInstantiate = WebAssembly.instantiate.bind(WebAssembly);
  const origInstantiateStreaming = typeof WebAssembly.instantiateStreaming === "function"
    ? WebAssembly.instantiateStreaming.bind(WebAssembly)
    : null;
  const recordExports = (exportsObj) => {
    if (!exportsObj || typeof exportsObj !== "object") return;
    for (const value of Object.values(exportsObj)) {
      if (value instanceof OrigMemory) tracked.add(value);
    }
  };
  WebAssembly.Memory = new Proxy(OrigMemory, {
    construct(target, args) {
      const mem = Reflect.construct(target, args, target);
      tracked.add(mem);
      return mem;
    },
  });
  WebAssembly.Instance = new Proxy(OrigInstance, {
    construct(target, args) {
      const inst = Reflect.construct(target, args, target);
      recordExports(inst.exports);
      return inst;
    },
  });
  WebAssembly.instantiate = async (...args) => {
    const result = await origInstantiate(...args);
    if (result && typeof result === "object") {
      if ("instance" in result && result.instance) recordExports(result.instance.exports);
      else if ("exports" in result) recordExports(result.exports);
    }
    return result;
  };
  if (origInstantiateStreaming) {
    WebAssembly.instantiateStreaming = async (...args) => {
      const result = await origInstantiateStreaming(...args);
      if (result && result.instance) recordExports(result.instance.exports);
      return result;
    };
  }
  self.addEventListener("message", (event) => {
    const data = event && event.data;
    if (!data || typeof data !== "object" || data.__tearleadsBenchProbe !== "memory") return;
    event.stopImmediatePropagation();
    let totalBytes = 0;
    let count = 0;
    for (const mem of tracked) {
      try {
        totalBytes += mem.buffer.byteLength;
        count += 1;
      } catch {
        // Ignore detached linear memories.
      }
    }
    const perfMem = typeof performance !== "undefined" ? performance.memory : undefined;
    self.postMessage({
      __tearleadsBenchProbeResult: true,
      requestId: data.requestId,
      wasmLinearMemoryBytes: totalBytes,
      wasmMemoryCount: count,
      workerJsHeapUsedBytes: typeof perfMem?.usedJSHeapSize === "number" ? perfMem.usedJSHeapSize : null,
      workerJsHeapTotalBytes: typeof perfMem?.totalJSHeapSize === "number" ? perfMem.totalJSHeapSize : null,
    });
  });
})();
`;

/**
 * Prepends a WebAssembly linear-memory observer prelude to a self-contained
 * worker bundle for the dedicated, non-timed memory-footprint probe pass.
 */
export function buildMemoryProbeWorkerSource(workerSource: string): string {
  return `${MEMORY_PROBE_WORKER_PRELUDE}\n${workerSource}`;
}

function renderBenchHtml(title: string, scriptPath: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${title}</title>
  </head>
  <body>
    <output>Loading benchmark harness</output>
    <script type="module" src="${scriptPath}"></script>
  </body>
</html>
`;
}

async function bundleBrowserEntry(entryPath: string): Promise<string> {
  const build = await Bun.build({
    entrypoints: [entryPath],
    format: "esm",
    minify: true,
    target: "browser",
  });
  const [output] = build.outputs;
  if (!build.success || !output) {
    throw new AggregateError(build.logs, `Failed to bundle ${entryPath}`);
  }
  return output.text();
}

function resolveSdkSqliteAsset(name: string): string {
  const resolved = fileURLToPath(
    import.meta.resolve(`@tearleads/client-sdk/sqlite/${name}`),
  );
  if (!existsSync(resolved)) {
    throw new Error(
      `Missing ${resolved}. Run \`bun run --filter='@tearleads/client-sdk' build\` first.`,
    );
  }
  return resolved;
}

function resolveArtifactPaths(): ArtifactSizePaths {
  return {
    engineWorkerJs: resolveSdkSqliteAsset("engine-worker.js"),
    sqliteWasm: resolveSdkSqliteAsset("sqlite3.wasm"),
    engineWasm: resolveSdkSqliteAsset("tearleads_engine_wasm.wasm"),
  };
}

interface BenchmarkServerAssets {
  readonly engineHtml: string;
  readonly engineClientJs: string;
  readonly engineWorkerSource: string;
  readonly memProbeEngineWorkerJs: string;
  readonly sqliteWasmBytes: Uint8Array<ArrayBuffer>;
  readonly engineWasmBytes: Uint8Array<ArrayBuffer>;
}

function toArrayBufferView(buf: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(buf.byteLength));
  copy.set(buf);
  return copy;
}

function createBenchmarkFetchHandler(
  assets: BenchmarkServerAssets,
): (request: Request) => Response {
  const html = {
    "Cache-Control": "no-store",
    "Content-Type": "text/html; charset=utf-8",
  };
  const js = {
    "Cache-Control": "no-store",
    "Content-Type": "application/javascript; charset=utf-8",
  };
  const wasm = {
    "Cache-Control": "no-store",
    "Content-Type": "application/wasm",
  };
  const routes = new Map<
    string,
    {
      readonly body: string | Uint8Array<ArrayBuffer>;
      readonly headers: Record<string, string>;
    }
  >([
    ["/bench/engine", { body: assets.engineHtml, headers: html }],
    ["/bench-engine.js", { body: assets.engineClientJs, headers: js }],
    ["/engine-worker.js", { body: assets.engineWorkerSource, headers: js }],
    [
      "/mem-probe-engine-worker.js",
      { body: assets.memProbeEngineWorkerJs, headers: js },
    ],
    ["/sqlite3.wasm", { body: assets.sqliteWasmBytes, headers: wasm }],
    [
      "/tearleads_engine_wasm.wasm",
      { body: assets.engineWasmBytes, headers: wasm },
    ],
  ]);
  return (request: Request) => {
    const entry = routes.get(new URL(request.url).pathname);
    return entry
      ? new Response(entry.body, { headers: entry.headers })
      : new Response("Not found", { status: 404 });
  };
}

export async function startBenchmarkServer(): Promise<BenchmarkServerHandle> {
  const assetPaths = resolveArtifactPaths();
  const engineEntry = fileURLToPath(
    new URL("./benchClientEngine.ts", import.meta.url),
  );

  const [engineClientJs, engineWorkerSource, sqliteWasmBytes, engineWasmBytes] =
    await Promise.all([
      bundleBrowserEntry(engineEntry),
      readFile(assetPaths.engineWorkerJs, "utf8"),
      readFile(assetPaths.sqliteWasm),
      readFile(assetPaths.engineWasm),
    ]);

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createBenchmarkFetchHandler({
      engineClientJs,
      engineHtml: renderBenchHtml(
        "Engine Worker Benchmark",
        "/bench-engine.js",
      ),
      engineWasmBytes: toArrayBufferView(engineWasmBytes),
      engineWorkerSource,
      memProbeEngineWorkerJs: buildMemoryProbeWorkerSource(engineWorkerSource),
      sqliteWasmBytes: toArrayBufferView(sqliteWasmBytes),
    }),
  });

  return {
    baseURL: `http://127.0.0.1:${server.port}`,
    assetPaths,
    stop: () => {
      void server.stop(true);
    },
  };
}
