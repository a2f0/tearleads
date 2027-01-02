import { type CoreWasmTransport, createEnvelopeClient } from "@tearleads/core";
import {
  createNativeCoreTransport,
  type NativeSqliteDatabase,
  nativeAes256GcmOpen,
  nativeAes256GcmSeal,
  openNativeMemoryDatabase,
} from "@tearleads/core/native";
import { decryptWithDek, encryptWithDek } from "@tearleads/crypto";
import { formatMs, formatSpeedup, tableRow } from "./reportFormat";
import type { RustCoreOperationBenchmark } from "./schema";
import { computeGeoMean, measureMedianOpMs, speedupOver } from "./stats";
import {
  type BenchmarkSuite,
  crossCheck,
  patternBytes,
  sameBytes,
} from "./suite";

export interface NativeRpcComparison {
  readonly id: string;
  readonly suite: string;
  readonly label: string;
  readonly wasmMs: number;
  readonly nativeMs: number;
  readonly nativeVsWasmSpeedup: number;
}

export interface NativeAeadComparison {
  readonly id: string;
  readonly label: string;
  readonly webCryptoMs: number;
  readonly wasmRpcMs: number;
  readonly nativeDirectMs: number;
  readonly nativeVsWebCryptoSpeedup: number;
  readonly nativeVsWasmSpeedup: number;
}

export interface NativeSqliteBenchmark {
  readonly id: string;
  readonly label: string;
  readonly nativeMs: number;
}

export interface NativeComparisonReport {
  readonly samples: number;
  readonly rpcGeoMeanSpeedup: number;
  readonly rpcComparisons: readonly NativeRpcComparison[];
  readonly directAead: readonly NativeAeadComparison[];
  readonly directSqlite: readonly NativeSqliteBenchmark[];
}

interface DirectAeadCase {
  readonly id: string;
  readonly label: string;
  readonly iters: number;
  readonly runWebCrypto: () => Promise<void>;
  readonly runWasm: () => void;
  readonly runNative: () => void;
}

export function loadNativeTransportOrThrow(): CoreWasmTransport {
  try {
    return createNativeCoreTransport();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to load @tearleads/core/native transport (${detail}). Run: bun run --filter @tearleads/core build:native`,
    );
  }
}

async function measureNativeRpcArm(options: {
  readonly suites: readonly BenchmarkSuite[];
  readonly wasmOperations: readonly RustCoreOperationBenchmark[];
  readonly nativeTransport: CoreWasmTransport;
  readonly samples: number;
  readonly iterationsOverride?: number;
}): Promise<readonly NativeRpcComparison[]> {
  const wasmById = new Map<string, number>();
  for (const op of options.wasmOperations) {
    if (op.rustWasmMs !== null) wasmById.set(op.id, op.rustWasmMs);
  }
  const comparisons: NativeRpcComparison[] = [];
  for (const suite of options.suites) {
    const specs = await suite.prepare({ transport: options.nativeTransport });
    for (const spec of specs) {
      const wasmMs = wasmById.get(spec.id);
      if (!spec.runRust || wasmMs === undefined) continue;
      const iters = options.iterationsOverride ?? spec.iterationsPerSample;
      const nativeMs = await measureMedianOpMs(
        spec.runRust,
        iters,
        options.samples,
      );
      comparisons.push({
        id: spec.id,
        suite: suite.id,
        label: spec.label,
        wasmMs,
        nativeMs,
        nativeVsWasmSpeedup: speedupOver(wasmMs, nativeMs),
      });
    }
  }
  return comparisons;
}

function makeAeadSizeCases(input: {
  readonly suffix: string;
  readonly sizeLabel: string;
  readonly dek: Uint8Array;
  readonly emptyAad: Uint8Array;
  readonly plaintext: Uint8Array;
  readonly sealed: { readonly iv: Uint8Array; readonly ciphertext: Uint8Array };
  readonly iters: number;
  readonly envelope: ReturnType<typeof createEnvelopeClient>;
}): readonly DirectAeadCase[] {
  const { dek, emptyAad, plaintext, sealed, iters, envelope } = input;
  return [
    {
      id: `native.aes-gcm-seal-${input.suffix}`,
      label: `AES-256-GCM seal (${input.sizeLabel})`,
      iters,
      runWebCrypto: async () => {
        await encryptWithDek(plaintext, dek);
      },
      runWasm: () => {
        envelope.aesGcmSeal({ key: dek, iv: sealed.iv, plaintext });
      },
      runNative: () => {
        nativeAes256GcmSeal({
          key: dek,
          iv: sealed.iv,
          aad: emptyAad,
          plaintext,
        });
      },
    },
    {
      id: `native.aes-gcm-open-${input.suffix}`,
      label: `AES-256-GCM open (${input.sizeLabel})`,
      iters,
      runWebCrypto: async () => {
        await decryptWithDek(sealed, dek);
      },
      runWasm: () => {
        envelope.aesGcmOpen({ key: dek, ...sealed });
      },
      runNative: () => {
        nativeAes256GcmOpen({
          key: dek,
          iv: sealed.iv,
          aad: emptyAad,
          ciphertext: sealed.ciphertext,
        });
      },
    },
  ];
}

async function buildDirectAeadCases(
  wasmTransport: CoreWasmTransport,
  iterationsOverride?: number,
): Promise<readonly DirectAeadCase[]> {
  const dek = patternBytes(32, 17, 5);
  const emptyAad = new Uint8Array(0);
  const small = patternBytes(4 * 1024);
  const large = patternBytes(1024 * 1024, 61, 9);
  const sealedSmall = await encryptWithDek(small, dek);
  const sealedLarge = await encryptWithDek(large, dek);
  const envelope = createEnvelopeClient(wasmTransport);

  crossCheck(
    sameBytes(
      nativeAes256GcmSeal({
        key: dek,
        iv: sealedSmall.iv,
        aad: emptyAad,
        plaintext: small,
      }),
      sealedSmall.ciphertext,
    ),
    "nativeAes256GcmSeal differs from WebCrypto encryptWithDek",
  );
  crossCheck(
    sameBytes(
      nativeAes256GcmOpen({
        key: dek,
        iv: sealedLarge.iv,
        aad: emptyAad,
        ciphertext: sealedLarge.ciphertext,
      }),
      large,
    ),
    "nativeAes256GcmOpen differs from WebCrypto decryptWithDek",
  );

  return [
    ...makeAeadSizeCases({
      suffix: "4kb",
      sizeLabel: "4 KB",
      dek,
      emptyAad,
      plaintext: small,
      sealed: sealedSmall,
      iters: iterationsOverride ?? 1000,
      envelope,
    }),
    ...makeAeadSizeCases({
      suffix: "1mb",
      sizeLabel: "1 MiB",
      dek,
      emptyAad,
      plaintext: large,
      sealed: sealedLarge,
      iters: iterationsOverride ?? 20,
      envelope,
    }),
  ];
}

async function measureDirectAead(
  wasmTransport: CoreWasmTransport,
  samples: number,
  iterationsOverride?: number,
): Promise<readonly NativeAeadComparison[]> {
  const cases = await buildDirectAeadCases(wasmTransport, iterationsOverride);
  const results: NativeAeadComparison[] = [];
  for (const item of cases) {
    const webCryptoMs = await measureMedianOpMs(
      item.runWebCrypto,
      item.iters,
      samples,
    );
    const wasmRpcMs = await measureMedianOpMs(
      item.runWasm,
      item.iters,
      samples,
    );
    const nativeDirectMs = await measureMedianOpMs(
      item.runNative,
      item.iters,
      samples,
    );
    results.push({
      id: item.id,
      label: item.label,
      webCryptoMs,
      wasmRpcMs,
      nativeDirectMs,
      nativeVsWebCryptoSpeedup: speedupOver(webCryptoMs, nativeDirectMs),
      nativeVsWasmSpeedup: speedupOver(wasmRpcMs, nativeDirectMs),
    });
  }
  return results;
}

function seedNativeSqlite(db: NativeSqliteDatabase): void {
  db.exec({
    sql: "CREATE TABLE docs (id TEXT PRIMARY KEY, folder_id TEXT NOT NULL, title TEXT NOT NULL, updated_at INTEGER NOT NULL); CREATE VIRTUAL TABLE docs_fts USING fts5(id UNINDEXED, title, body); CREATE TABLE scratch (id INTEGER PRIMARY KEY, payload TEXT NOT NULL); BEGIN;",
    rowMode: "array",
  });
  for (let i = 0; i < 100; i += 1) {
    const id = `doc-${String(i).padStart(4, "0")}`;
    const title = `Quarterly engineering note ${i}`;
    db.exec({
      sql: "INSERT INTO docs (id, folder_id, title, updated_at) VALUES (?1, ?2, ?3, ?4)",
      bind: [id, `folder-${i % 10}`, title, 1_700_000_000 + i],
      rowMode: "array",
    });
    db.exec({
      sql: "INSERT INTO docs_fts (id, title, body) VALUES (?1, ?2, ?3)",
      bind: [
        id,
        title,
        `Rust core profiling benchmark document ${i} covering SQLite FTS5 search`,
      ],
      rowMode: "array",
    });
  }
  db.exec({ sql: "COMMIT;", rowMode: "array" });

  crossCheck(
    db.exec({
      sql: "SELECT id, folder_id, title, updated_at FROM docs ORDER BY updated_at DESC",
      rowMode: "object",
    }).rows.length === 100,
    "native SQLite fixture did not return 100 rows",
  );
  crossCheck(
    db.exec({
      sql: "SELECT id, title, bm25(docs_fts) AS rank FROM docs_fts WHERE docs_fts MATCH ?1 ORDER BY rank LIMIT 20",
      bind: ["profiling AND sqlite"],
      rowMode: "object",
    }).rows.length === 20,
    "native SQLite FTS5 query did not return 20 rows",
  );
}

async function measureDirectSqlite(
  samples: number,
  iterationsOverride?: number,
): Promise<readonly NativeSqliteBenchmark[]> {
  const db = openNativeMemoryDatabase();
  try {
    seedNativeSqlite(db);
    const queries: readonly {
      readonly id: string;
      readonly label: string;
      readonly iters: number;
      readonly run: () => void;
    }[] = [
      {
        id: "native.sqlite-select-100-object",
        label: "SQLite select 100 rows (object mode)",
        iters: iterationsOverride ?? 50,
        run: () => {
          db.exec({
            sql: "SELECT id, folder_id, title, updated_at FROM docs ORDER BY updated_at DESC",
            rowMode: "object",
          });
        },
      },
      {
        id: "native.sqlite-select-100-array",
        label: "SQLite select 100 rows (array mode)",
        iters: iterationsOverride ?? 50,
        run: () => {
          db.exec({
            sql: "SELECT id, folder_id, title, updated_at FROM docs ORDER BY updated_at DESC",
            rowMode: "array",
          });
        },
      },
      {
        id: "native.sqlite-fts5-query",
        label: "SQLite FTS5 BM25 query (top 20)",
        iters: iterationsOverride ?? 100,
        run: () => {
          db.exec({
            sql: "SELECT id, title, bm25(docs_fts) AS rank FROM docs_fts WHERE docs_fts MATCH ?1 ORDER BY rank LIMIT 20",
            bind: ["profiling AND sqlite"],
            rowMode: "object",
          });
        },
      },
      {
        id: "native.sqlite-insert-100",
        label: "SQLite transactional insert (100 rows)",
        iters: iterationsOverride ?? 10,
        run: () => {
          db.exec({ sql: "BEGIN; DELETE FROM scratch;", rowMode: "array" });
          for (let i = 0; i < 100; i += 1) {
            db.exec({
              sql: "INSERT INTO scratch (id, payload) VALUES (?1, ?2)",
              bind: [i, "payload-row"],
              rowMode: "array",
            });
          }
          db.exec({ sql: "COMMIT;", rowMode: "array" });
        },
      },
    ];
    const results: NativeSqliteBenchmark[] = [];
    for (const query of queries) {
      results.push({
        id: query.id,
        label: query.label,
        nativeMs: await measureMedianOpMs(query.run, query.iters, samples),
      });
    }
    return results;
  } finally {
    db.close();
  }
}

/**
 * Measures `@tearleads/core/native` across every compared RPC operation plus
 * direct native AES-256-GCM and `tearleads-sqlite` operations.
 */
export async function runNativeComparison(options: {
  readonly suites: readonly BenchmarkSuite[];
  readonly wasmTransport: CoreWasmTransport;
  readonly wasmOperations: readonly RustCoreOperationBenchmark[];
  readonly samples: number;
  readonly iterationsOverride?: number;
}): Promise<NativeComparisonReport> {
  const nativeTransport = loadNativeTransportOrThrow();
  const rpcComparisons = await measureNativeRpcArm({
    suites: options.suites,
    wasmOperations: options.wasmOperations,
    nativeTransport,
    samples: options.samples,
    ...(options.iterationsOverride === undefined
      ? {}
      : { iterationsOverride: options.iterationsOverride }),
  });
  const directAead = await measureDirectAead(
    options.wasmTransport,
    options.samples,
    options.iterationsOverride,
  );
  const directSqlite = await measureDirectSqlite(
    options.samples,
    options.iterationsOverride,
  );
  return {
    samples: options.samples,
    rpcGeoMeanSpeedup: computeGeoMean(
      rpcComparisons.map((entry) => entry.nativeVsWasmSpeedup),
    ),
    rpcComparisons,
    directAead,
    directSqlite,
  };
}

export function formatNativeComparisonReport(
  report: NativeComparisonReport,
): string {
  const geo =
    report.rpcComparisons.length === 0
      ? "n/a"
      : formatSpeedup(report.rpcGeoMeanSpeedup);
  const lines = [
    `Native @tearleads/core/native Comparison (samples=${report.samples})`,
    `Geo-mean speedup (Native FFI RPC vs WASM RPC, ${report.rpcComparisons.length} compared operations): ${geo}`,
    "",
    "Protobuf RPC Transport (Native bun:ffi vs WASM)",
    "| Operation | Suite | WASM (ms) | Native FFI (ms) | Native vs WASM |",
    "| --- | --- | ---: | ---: | ---: |",
    ...report.rpcComparisons.map((entry) =>
      tableRow(
        entry.label,
        entry.suite,
        formatMs(entry.wasmMs),
        formatMs(entry.nativeMs),
        formatSpeedup(entry.nativeVsWasmSpeedup),
      ),
    ),
    "",
    "Direct Native Bulk AES-256-GCM (bun:ffi vs WebCrypto vs WASM RPC)",
    "| Operation | WebCrypto (ms) | WASM RPC (ms) | Native FFI (ms) | vs WebCrypto | vs WASM |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...report.directAead.map((entry) =>
      tableRow(
        entry.label,
        formatMs(entry.webCryptoMs),
        formatMs(entry.wasmRpcMs),
        formatMs(entry.nativeDirectMs),
        formatSpeedup(entry.nativeVsWebCryptoSpeedup),
        formatSpeedup(entry.nativeVsWasmSpeedup),
      ),
    ),
    "",
    "Direct Native SQLite3MultipleCiphers (openNativeMemoryDatabase)",
    "| Operation | Native FFI (ms) |",
    "| --- | ---: |",
    ...report.directSqlite.map((entry) =>
      tableRow(entry.label, formatMs(entry.nativeMs)),
    ),
  ];
  return lines.join("\n");
}
