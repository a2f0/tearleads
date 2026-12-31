import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { createEngineWasmHost } from "../engineWasm";
import { ErrorCode } from "../generated/tearleads/core/v1/rpc_pb";
import { TearleadsCoreError } from "../rpc";
import {
  createBunSqliteAdapter,
  createMemoryBlobStore,
  ENGINE_WASM_PATH,
} from "./engineWasm.testUtils";
import {
  executeHostBlobFrame,
  executeHostSqlFrame,
  isStorageFullError,
} from "./engineWasmCodec";
import { SQL_STATUS } from "./engineWasmFrame";
import {
  decodeBlobResponseFrame,
  decodeSqlResponseFrame,
  encodeBlobRequestFrame,
  encodeSqlRequestFrame,
} from "./engineWasmFrame.testUtils";

function expectStorageFullCoreError(run: () => void): void {
  let caught: unknown;
  try {
    run();
  } catch (err: unknown) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(TearleadsCoreError);
  if (caught instanceof TearleadsCoreError) {
    expect(caught.code).toBe(ErrorCode.RESOURCE_EXHAUSTED);
    expect(caught.message).toStartWith("[storage_full] ");
  }
}

describe("storage-full classification and WASM host framing", () => {
  test("isStorageFullError classifies QuotaExceededError, SQLITE_FULL, ENOSPC, EDQUOT, and nested causes", () => {
    const quotaDom = new DOMException(
      "The quota has been exceeded.",
      "QuotaExceededError",
    );
    const firefoxQuota = new Error("storage limit reached");
    firefoxQuota.name = "NS_ERROR_DOM_QUOTA_REACHED";
    const wrapped = new Error("blob pack write failed", { cause: quotaDom });
    const sqliteCodeErr = Object.assign(new Error("write failed"), {
      resultCode: 13,
    });
    const sqliteErrnoErr = Object.assign(new Error("write failed"), {
      errno: 13,
      name: "SQLiteError",
    });
    const enospcCodeErr = Object.assign(new Error("write failed"), {
      code: "ENOSPC",
    });
    const posixEaccesErr = Object.assign(new Error("permission denied"), {
      code: "EACCES",
      errno: 13,
    });

    for (const candidate of [
      quotaDom,
      firefoxQuota,
      wrapped,
      sqliteCodeErr,
      sqliteErrnoErr,
      enospcCodeErr,
      new Error("SQLITE_FULL: database or disk is full"),
      new Error("ENOSPC: no space left on device, write"),
      new Error("EDQUOT: disk quota exceeded"),
      { code: 22, name: "DOMException" },
    ]) {
      expect(isStorageFullError(candidate)).toBe(true);
    }

    for (const nonFull of [
      posixEaccesErr,
      { errno: 13, message: "permission denied" },
      new Error("SQLITE_BUSY: database is locked"),
      new Error("no such table: missing"),
      new Error("permission denied"),
      null,
      undefined,
      "plain error",
    ]) {
      expect(isStorageFullError(nonFull)).toBe(false);
    }
  });

  test("host SQL and blob frames emit storageFull status on SQLITE_FULL and QuotaExceededError", () => {
    const sqlResponse = decodeSqlResponseFrame(
      executeHostSqlFrame(
        {
          changes: () => 0,
          exec() {
            throw new Error("SQLITE_FULL: database or disk is full");
          },
        },
        encodeSqlRequestFrame("INSERT INTO t VALUES (1)"),
      ),
    );
    expect(sqlResponse).toEqual({
      message: "SQLITE_FULL: database or disk is full",
      ok: false,
      status: SQL_STATUS.storageFull,
    });

    const blobResponse = decodeBlobResponseFrame(
      executeHostBlobFrame(
        {
          deleteBlob: () => undefined,
          readBlob: () => null,
          writeBlob() {
            throw new DOMException(
              "The quota has been exceeded.",
              "QuotaExceededError",
            );
          },
        },
        encodeBlobRequestFrame("write", "k1", Uint8Array.of(1, 2, 3)),
      ),
    );
    expect(blobResponse).toEqual({
      message: "The quota has been exceeded.",
      reply: "storageFull",
    });
  });

  test("real engine-wasm surfaces RESOURCE_EXHAUSTED + [storage_full] on SQLITE_FULL and blob QuotaExceededError", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    const db = new Database(":memory:");
    const baseBlobs = createMemoryBlobStore();
    let quotaExceeded = false;
    const host = createEngineWasmHost({
      blobs: {
        deleteBlob: (key) => baseBlobs.deleteBlob(key),
        readBlob: (key) => baseBlobs.readBlob(key),
        writeBlob(key, bytes) {
          if (quotaExceeded) {
            throw new DOMException(
              "The quota has been exceeded.",
              "QuotaExceededError",
            );
          }
          baseBlobs.writeBlob(key, bytes);
        },
      },
      database: createBunSqliteAdapter(db),
      nowMs: () => 1_775_044_800_000,
      wasmModule: wasmBytes,
    });

    try {
      host.migrateSchema();

      // 1. Browser OPFS QuotaExceededError on writeBlob -> RESOURCE_EXHAUSTED + [storage_full].
      quotaExceeded = true;
      expectStorageFullCoreError(() => {
        host.writeBlob("k-quota", new TextEncoder().encode("payload"));
      });
      quotaExceeded = false;

      // 2. Real SQLite SQLITE_FULL via PRAGMA max_page_count -> RESOURCE_EXHAUSTED + [storage_full].
      db.exec("PRAGMA max_page_count = 1");
      expectStorageFullCoreError(() => {
        host.saveDocument({
          localId: "doc-wasm-full",
          organizationId: "org-1",
          text: "A".repeat(128 * 1024),
        });
      });
    } finally {
      host.dispose();
      db.close();
    }
  });
});
