import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeBlobManager } from "./nativeBlobManager";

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

  test("hashes namespaces and keys to prevent path traversal and supports wipeAll", async () => {
    const payload = ENCODER.encode("contained-secret");
    await manager.writeBytes("../escape", "../../etc/passwd", payload);
    const read = await manager.readRange("../escape", "../../etc/passwd");
    expect(read?.bytes).toEqual(payload);

    await manager.wipeAll();
    expect(await manager.readRange("../escape", "../../etc/passwd")).toBeNull();
  });
});
