import { afterEach, expect, mock, test } from "bun:test";
import { base64ToBytes } from "@tearleads/encoding";

interface WriteFileCall {
  data: string;
  directory: string;
  path: string;
  recursive?: boolean;
}
interface AppendFileCall {
  data: string;
  directory: string;
  path: string;
}
interface ShareCall {
  dialogTitle?: string;
  title?: string;
  url?: string;
}
interface DeleteCall {
  directory: string;
  path: string;
}

// Mutable fixture the mocked native plugins record into, plus the behaviors a
// test arms before saving (a share rejection, a returned uri).
const fixture: {
  appendCalls: AppendFileCall[];
  appendFailOnCall: number | null;
  writeCalls: WriteFileCall[];
  writeFailOnCall: number | null;
  shareCalls: ShareCall[];
  deleteCalls: DeleteCall[];
  writeUri: string;
  shareRejection: Error | null;
} = {
  appendCalls: [],
  appendFailOnCall: null,
  writeCalls: [],
  writeFailOnCall: null,
  shareCalls: [],
  deleteCalls: [],
  writeUri: "file:///cache/download",
  shareRejection: null,
};

mock.module("@capacitor/filesystem", () => ({
  Directory: { Cache: "CACHE" },
  Filesystem: {
    appendFile: (options: AppendFileCall) => {
      fixture.appendCalls.push(options);
      if (
        fixture.appendFailOnCall !== null &&
        fixture.appendCalls.length === fixture.appendFailOnCall
      ) {
        return Promise.reject(new Error("ENOSPC: no space left on device"));
      }
      return Promise.resolve();
    },
    writeFile: (options: WriteFileCall) => {
      fixture.writeCalls.push(options);
      if (
        fixture.writeFailOnCall !== null &&
        fixture.writeCalls.length === fixture.writeFailOnCall
      ) {
        return Promise.reject(new Error("ENOSPC: first chunk failed"));
      }
      return Promise.resolve({ uri: fixture.writeUri });
    },
    deleteFile: (options: DeleteCall) => {
      fixture.deleteCalls.push(options);
      return Promise.resolve();
    },
  },
}));

mock.module("@capacitor/share", () => ({
  Share: {
    share: (options: ShareCall) => {
      fixture.shareCalls.push(options);
      return fixture.shareRejection
        ? Promise.reject(fixture.shareRejection)
        : Promise.resolve({
            activityType: "com.apple.UIKit.activity.SaveToFile",
          });
    },
  },
}));

// Imported after the module mocks so the saver binds to them, not the real
// native bridge.
const { createCapacitorFileSaver } = await import("./capacitorFileSaver");

afterEach(() => {
  fixture.appendCalls = [];
  fixture.appendFailOnCall = null;
  fixture.writeCalls = [];
  fixture.writeFailOnCall = null;
  fixture.shareCalls = [];
  fixture.deleteCalls = [];
  fixture.writeUri = "file:///cache/download";
  fixture.shareRejection = null;
});

// Lets the finally-block cleanup (deleteFile) settle before assertions.
function flushAsync(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

test("writes base64 bytes to the cache, then opens the share sheet", async () => {
  const saver = createCapacitorFileSaver();
  const data = new Uint8Array([1, 2, 3, 4]) as Uint8Array<ArrayBuffer>;

  await saver.saveFile({ data, fileName: "notes.txt", mimeType: "text/plain" });

  expect(fixture.writeCalls).toHaveLength(1);
  const write = fixture.writeCalls[0];
  expect(write?.directory).toBe("CACHE");
  expect(write?.path).toBe("notes.txt");
  // The bytes are handed to writeFile as base64 (native cannot take a raw
  // Uint8Array), so decoding them round-trips to the original file.
  expect([...base64ToBytes(write?.data ?? "")]).toEqual([1, 2, 3, 4]);

  expect(fixture.shareCalls).toHaveLength(1);
  expect(fixture.shareCalls[0]?.url).toBe("file:///cache/download");
  expect(fixture.shareCalls[0]?.title).toBe("notes.txt");
});

test("flattens path separators in the file name so the write stays flat", async () => {
  const saver = createCapacitorFileSaver();

  await saver.saveFile({
    data: new Uint8Array([0]) as Uint8Array<ArrayBuffer>,
    fileName: "blobs/2026/report.pdf",
    mimeType: null,
  });

  expect(fixture.writeCalls[0]?.path).toBe("blobs_2026_report.pdf");
});

test("rejects a bare dot/dot-dot name so the write cannot escape the cache dir", async () => {
  const saver = createCapacitorFileSaver();

  for (const fileName of ["..", ".", "   "]) {
    await saver.saveFile({
      data: new Uint8Array([0]) as Uint8Array<ArrayBuffer>,
      fileName,
    });
  }

  expect(fixture.writeCalls.map((call) => call.path)).toEqual([
    "download",
    "download",
    "download",
  ]);
});

test("removes the staged cache copy after the share completes", async () => {
  const saver = createCapacitorFileSaver();

  await saver.saveFile({
    data: new Uint8Array([9]) as Uint8Array<ArrayBuffer>,
    fileName: "a.bin",
  });
  await flushAsync();

  expect(fixture.deleteCalls).toEqual([{ directory: "CACHE", path: "a.bin" }]);
});

test("swallows a user-cancelled share instead of surfacing it as a failure", async () => {
  fixture.shareRejection = new Error("Share canceled");
  const saver = createCapacitorFileSaver();

  // Resolves (no throw) even though the native share rejected on cancel.
  await saver.saveFile({
    data: new Uint8Array([1]) as Uint8Array<ArrayBuffer>,
    fileName: "a.bin",
  });
  await flushAsync();

  // The cache copy is still cleaned up after a cancel.
  expect(fixture.deleteCalls).toHaveLength(1);
});

test("re-throws a genuine share failure", async () => {
  fixture.shareRejection = new Error("share target unavailable");
  const saver = createCapacitorFileSaver();

  await expect(
    saver.saveFile({
      data: new Uint8Array([1]) as Uint8Array<ArrayBuffer>,
      fileName: "a.bin",
    }),
  ).rejects.toThrow("share target unavailable");
});

async function* chunksOf(
  parts: ReadonlyArray<Uint8Array<ArrayBuffer>>,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  for (const part of parts) {
    yield part;
  }
}

test("saveFileStream stages multi-chunk streams with writeFile + appendFile, shares, and cleans up", async () => {
  const saver = createCapacitorFileSaver();
  const c1 = new Uint8Array([0x54, 0x42, 0x55, 0x31]);
  const c2 = new Uint8Array([0x10, 0x20, 0x30]);
  const c3 = new Uint8Array([0x40, 0x50]);

  const outcome = await saver.saveFileStream?.({
    chunks: chunksOf([c1, new Uint8Array(0), c2, c3]),
    fileName: "backups/vault.tbu",
    mimeType: "application/octet-stream",
  });
  await flushAsync();

  expect(outcome).toBe("saved");
  expect(fixture.writeCalls).toHaveLength(1);
  expect(fixture.writeCalls[0]?.path).toBe("backups_vault.tbu");
  expect([...base64ToBytes(fixture.writeCalls[0]?.data ?? "")]).toEqual([
    ...c1,
  ]);
  expect(fixture.appendCalls).toHaveLength(2);
  expect(fixture.appendCalls.map((call) => call.path)).toEqual([
    "backups_vault.tbu",
    "backups_vault.tbu",
  ]);
  expect([
    ...base64ToBytes(fixture.appendCalls[0]?.data ?? ""),
    ...base64ToBytes(fixture.appendCalls[1]?.data ?? ""),
  ]).toEqual([...c2, ...c3]);
  expect(fixture.shareCalls).toHaveLength(1);
  expect(fixture.deleteCalls).toEqual([
    { directory: "CACHE", path: "backups_vault.tbu" },
  ]);
});

test("saveFileStream handles an empty stream and returns cancelled when share is dismissed", async () => {
  fixture.shareRejection = new Error("Share canceled");
  const saver = createCapacitorFileSaver();

  const outcome = await saver.saveFileStream?.({
    chunks: chunksOf([]),
    fileName: "empty.tbu",
  });
  await flushAsync();

  expect(outcome).toBe("cancelled");
  expect(fixture.writeCalls).toHaveLength(1);
  expect(fixture.writeCalls[0]?.data).toBe("");
  expect(fixture.appendCalls).toHaveLength(0);
  expect(fixture.deleteCalls).toEqual([
    { directory: "CACHE", path: "empty.tbu" },
  ]);
});

test("saveFileStream deletes the partial cache file when appendFile fails mid-stream", async () => {
  fixture.appendFailOnCall = 1;
  const saver = createCapacitorFileSaver();

  await expect(
    saver.saveFileStream?.({
      chunks: chunksOf([new Uint8Array([1, 2]), new Uint8Array([3, 4])]),
      fileName: "partial.tbu",
    }),
  ).rejects.toThrow("ENOSPC");

  expect(fixture.shareCalls).toHaveLength(0);
  expect(fixture.deleteCalls).toEqual([
    { directory: "CACHE", path: "partial.tbu" },
  ]);
});

test("saveFileStream cleans up any partially written file when the first writeFile fails", async () => {
  fixture.writeFailOnCall = 1;
  const saver = createCapacitorFileSaver();

  await expect(
    saver.saveFileStream?.({
      chunks: chunksOf([new Uint8Array([1, 2])]),
      fileName: "first-fail.tbu",
    }),
  ).rejects.toThrow("ENOSPC");

  expect(fixture.shareCalls).toHaveLength(0);
  expect(fixture.deleteCalls).toEqual([
    { directory: "CACHE", path: "first-fail.tbu" },
  ]);
});
