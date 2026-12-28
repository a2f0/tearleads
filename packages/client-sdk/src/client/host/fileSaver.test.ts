import { expect, test } from "bun:test";
import {
  type FileSaver,
  type SaveFileRequest,
  type SaveFileStreamRequest,
  saveFileStreamToSaver,
} from "./fileSaver";

async function* chunksOf(
  parts: ReadonlyArray<Uint8Array<ArrayBuffer>>,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  for (const part of parts) {
    yield part;
  }
}

test("saveFileStreamToSaver delegates directly to saveFileStream when implemented", async () => {
  const streamedChunks: Uint8Array<ArrayBuffer>[] = [];
  let legacySaveCalled = false;
  const capturedRequests: SaveFileStreamRequest[] = [];
  const saver: FileSaver = {
    async saveFile() {
      legacySaveCalled = true;
    },
    async saveFileStream(request) {
      capturedRequests.push(request);
      for await (const chunk of request.chunks) {
        streamedChunks.push(chunk);
      }
      return "saved";
    },
  };

  const c1 = new Uint8Array([1, 2, 3]);
  const c2 = new Uint8Array([4, 5]);
  const outcome = await saveFileStreamToSaver(saver, {
    chunks: chunksOf([c1, c2]),
    fileName: "backup.tbu",
    mimeType: "application/octet-stream",
    totalBytes: 5,
  });

  expect(outcome).toBe("saved");
  expect(legacySaveCalled).toBe(false);
  expect(capturedRequests).toHaveLength(1);
  expect(capturedRequests[0]?.fileName).toBe("backup.tbu");
  expect(capturedRequests[0]?.totalBytes).toBe(5);
  expect(streamedChunks).toEqual([c1, c2]);
});

test("saveFileStreamToSaver forwards explicit cancelled outcome from saveFileStream", async () => {
  const saver: FileSaver = {
    async saveFile() {
      throw new Error("should not reach saveFile");
    },
    async saveFileStream() {
      return "cancelled";
    },
  };

  const outcome = await saveFileStreamToSaver(saver, {
    chunks: chunksOf([new Uint8Array([1, 2, 3])]),
    fileName: "dismissed.tbu",
  });
  expect(outcome).toBe("cancelled");
});

test("saveFileStreamToSaver falls back to concatenating chunks into saveFile when saveFileStream is absent", async () => {
  const saved: SaveFileRequest[] = [];
  const saver: FileSaver = {
    async saveFile(request) {
      saved.push(request);
    },
  };

  const outcome = await saveFileStreamToSaver(saver, {
    chunks: chunksOf([
      new Uint8Array([0x54, 0x42]),
      new Uint8Array(0),
      new Uint8Array([0x55, 0x31]),
    ]),
    fileName: "fallback.tbu",
    mimeType: "application/octet-stream",
    totalBytes: 4,
  });

  expect(outcome).toBe("saved");

  expect(saved).toHaveLength(1);
  expect(saved[0]?.fileName).toBe("fallback.tbu");
  expect(saved[0]?.mimeType).toBe("application/octet-stream");
  expect([...(saved[0]?.data ?? [])]).toEqual([0x54, 0x42, 0x55, 0x31]);
});

test("saveFileStreamToSaver handles empty chunk streams in fallback mode", async () => {
  const saved: SaveFileRequest[] = [];
  const saver: FileSaver = {
    async saveFile(request) {
      saved.push(request);
    },
  };

  await saveFileStreamToSaver(saver, {
    chunks: chunksOf([]),
    fileName: "empty.bin",
  });

  expect(saved).toHaveLength(1);
  expect(saved[0]?.data.byteLength).toBe(0);
});

test("saveFileStreamToSaver propagates errors thrown by the chunk producer", async () => {
  const saver: FileSaver = {
    async saveFile() {
      throw new Error("should not reach saveFile");
    },
  };
  async function* failingChunks(): AsyncGenerator<Uint8Array<ArrayBuffer>> {
    yield new Uint8Array([1, 2]);
    throw new Error("chunk producer boom");
  }

  await expect(
    saveFileStreamToSaver(saver, {
      chunks: failingChunks(),
      fileName: "broken.tbu",
    }),
  ).rejects.toThrow("chunk producer boom");
});
