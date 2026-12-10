import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_NATIVE_BLOB_READ_BYTES,
  NativeBlobManager,
} from "./nativeBlobManager";

const ENCODER = new TextEncoder();

describe("NativeBlobManager", () => {
  let rootDir = "";
  let blobsDir = "";
  let manager: NativeBlobManager;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "tearleads-electrobun-blobs-"));
    blobsDir = join(rootDir, "native-blobs");
    manager = new NativeBlobManager(blobsDir);
  });

  afterEach(async () => {
    await manager.closeAll();
    await rm(rootDir, { force: true, recursive: true });
  });

  test("writes, stats, reads full/ranged bytes, and deletes atomically", async () => {
    expect(await manager.stat("ns-a", "slot-1")).toEqual({
      byteLength: 0,
      exists: false,
    });
    expect(await manager.readRange("ns-a", "slot-1")).toBeNull();

    const payload = ENCODER.encode("0123456789abcdef");
    await manager.writeBytes("ns-a", "slot-1", payload);

    expect(await manager.stat("ns-a", "slot-1")).toEqual({
      byteLength: 16,
      exists: true,
    });
    expect(await manager.readRange("ns-a", "slot-1")).toEqual({
      bytes: payload,
      totalByteLength: 16,
    });
    expect(await manager.readRange("ns-a", "slot-1", 4, 6)).toEqual({
      bytes: ENCODER.encode("456789"),
      totalByteLength: 16,
    });

    await expect(manager.readRange("ns-a", "slot-1", -1, 4)).rejects.toThrow(
      "non-negative safe integers",
    );
    await expect(manager.readRange("ns-a", "slot-1", 10, 10)).rejects.toThrow(
      "exceeds stored file length",
    );

    await manager.deleteBytes("ns-a", "slot-1");
    expect(await manager.stat("ns-a", "slot-1")).toEqual({
      byteLength: 0,
      exists: false,
    });
  });

  test("supports multi-chunk streaming uploads and cleans up aborted temp files", async () => {
    const uploadId = await manager.beginWrite("ns-stream", "big-blob");
    await manager.appendChunk(uploadId, ENCODER.encode("chunk-1|"));
    await manager.appendChunk(uploadId, ENCODER.encode("chunk-2|"));
    await manager.appendChunk(uploadId, ENCODER.encode("chunk-3"));
    await manager.commitWrite(uploadId);

    const read = await manager.readRange("ns-stream", "big-blob");
    expect(read?.bytes).toEqual(ENCODER.encode("chunk-1|chunk-2|chunk-3"));

    const abortedId = await manager.beginWrite("ns-stream", "aborted-blob");
    await manager.appendChunk(abortedId, ENCODER.encode("partial"));
    await manager.abortWrite(abortedId);

    expect(await manager.stat("ns-stream", "aborted-blob")).toEqual({
      byteLength: 0,
      exists: false,
    });
    const dirs = await readdir(blobsDir);
    const files = await readdir(join(blobsDir, dirs[0] ?? ""));
    expect(files.some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  test("reaps idle abandoned uploads so leaked streams never exhaust capacity", async () => {
    let clock = 1_000;
    const expiringManager = new NativeBlobManager(join(rootDir, "expiring"), {
      now: () => clock,
      uploadIdleTimeoutMs: 500,
    });
    try {
      const leakedIds: string[] = [];
      for (let i = 0; i < 16; i += 1) {
        leakedIds.push(await expiringManager.beginWrite("ns", `slot-${i}`));
      }
      await expect(
        expiringManager.beginWrite("ns", "slot-overflow"),
      ).rejects.toThrow("Too many concurrent native blob uploads");

      // Advance past the idle timeout: abandoned uploads are reaped and unlinked.
      clock += 600;
      const freshId = await expiringManager.beginWrite("ns", "slot-recovered");
      await expiringManager.appendChunk(freshId, ENCODER.encode("recovered"));
      await expiringManager.commitWrite(freshId);

      await expect(
        expiringManager.appendChunk(leakedIds[0] ?? "", ENCODER.encode("late")),
      ).rejects.toThrow("Unknown or closed native blob upload");
      expect(
        (await expiringManager.readRange("ns", "slot-recovered"))?.bytes,
      ).toEqual(ENCODER.encode("recovered"));
    } finally {
      await expiringManager.closeAll();
    }
  });

  test("enforces MAX_NATIVE_BLOB_READ_BYTES cap on single reads", async () => {
    const oversized = new Uint8Array(MAX_NATIVE_BLOB_READ_BYTES + 1);
    const uploadId = await manager.beginWrite("ns-big", "huge");
    await manager.appendChunk(uploadId, oversized);
    await manager.commitWrite(uploadId);

    await expect(manager.readRange("ns-big", "huge")).rejects.toThrow(
      "use chunked range reads",
    );
    const chunk = await manager.readRange("ns-big", "huge", 0, 1024);
    expect(chunk?.bytes.byteLength).toBe(1024);
    expect(chunk?.totalByteLength).toBe(MAX_NATIVE_BLOB_READ_BYTES + 1);
  });

  test("aborts streaming upload when maxUploadBytes cap is exceeded", async () => {
    const capped = new NativeBlobManager(join(rootDir, "capped"), {
      maxUploadBytes: 10,
    });
    try {
      const uploadId = await capped.beginWrite("ns", "cap-test");
      await capped.appendChunk(uploadId, ENCODER.encode("123456"));
      await expect(
        capped.appendChunk(uploadId, ENCODER.encode("78901")),
      ).rejects.toThrow("exceeds maximum size");
      await expect(capped.commitWrite(uploadId)).rejects.toThrow(
        "Unknown or closed",
      );
    } finally {
      await capped.closeAll();
    }
  });

  test("hashes namespaces and keys to prevent path traversal and supports wipeAll", async () => {
    const payload = ENCODER.encode("contained-secret");
    await manager.writeBytes("../escape", "../../etc/passwd", payload);
    const read = await manager.readRange("../escape", "../../etc/passwd");
    expect(read?.bytes).toEqual(payload);

    await manager.wipeAll();
    expect(await manager.readRange("../escape", "../../etc/passwd")).toBeNull();
  });
});
