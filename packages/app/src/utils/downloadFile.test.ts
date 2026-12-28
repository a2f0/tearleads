import { afterEach, expect, spyOn, test } from "bun:test";
import { createBrowserFileSaver } from "./downloadFile";

const originalShowSaveFilePicker = Reflect.get(
  globalThis,
  "showSaveFilePicker",
);

afterEach(() => {
  if (originalShowSaveFilePicker === undefined) {
    Reflect.deleteProperty(globalThis, "showSaveFilePicker");
  } else {
    Reflect.set(globalThis, "showSaveFilePicker", originalShowSaveFilePicker);
  }
});

async function* chunksOf(
  parts: ReadonlyArray<Uint8Array<ArrayBuffer>>,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  for (const part of parts) {
    yield part;
  }
}

test("createBrowserFileSaver.saveFileStream writes chunks directly via showSaveFilePicker when available", async () => {
  const written: Uint8Array[] = [];
  let closed = false;
  let aborted = false;
  let suggestedName: string | undefined;
  const createObjectUrl = spyOn(URL, "createObjectURL");

  Reflect.set(
    globalThis,
    "showSaveFilePicker",
    async (options?: { suggestedName?: string }) => {
      suggestedName = options?.suggestedName;
      return {
        async createWritable() {
          return {
            async write(chunk: Uint8Array<ArrayBuffer>) {
              written.push(chunk.slice());
            },
            async close() {
              closed = true;
            },
            async abort() {
              aborted = true;
            },
          };
        },
      };
    },
  );

  try {
    const saver = createBrowserFileSaver();
    const outcome = await saver.saveFileStream?.({
      chunks: chunksOf([
        new Uint8Array([0x54, 0x42]),
        new Uint8Array(0),
        new Uint8Array([0x55, 0x31]),
      ]),
      fileName: "vault-backup.tbu",
      mimeType: "application/octet-stream",
      totalBytes: 4,
    });

    expect(outcome).toBe("saved");

    expect(suggestedName).toBe("vault-backup.tbu");
    expect(written).toEqual([
      new Uint8Array([0x54, 0x42]),
      new Uint8Array([0x55, 0x31]),
    ]);
    expect(closed).toBe(true);
    expect(aborted).toBe(false);
    expect(createObjectUrl).not.toHaveBeenCalled();
  } finally {
    createObjectUrl.mockRestore();
  }
});

test("createBrowserFileSaver.saveFileStream treats AbortError from showSaveFilePicker as a clean cancellation without reading chunks", async () => {
  let chunksRead = 0;
  async function* trackedChunks(): AsyncGenerator<Uint8Array<ArrayBuffer>> {
    chunksRead += 1;
    yield new Uint8Array([1, 2, 3]);
  }

  Reflect.set(globalThis, "showSaveFilePicker", async () => {
    const err = new Error("The user aborted a request.");
    err.name = "AbortError";
    throw err;
  });

  const saver = createBrowserFileSaver();
  const outcome = await saver.saveFileStream?.({
    chunks: trackedChunks(),
    fileName: "cancelled.tbu",
  });

  expect(outcome).toBe("cancelled");
  expect(chunksRead).toBe(0);
});

test("createBrowserFileSaver.saveFileStream aborts the writable stream, removes empty placeholder files, and rethrows when writing fails", async () => {
  let abortReason: unknown = null;
  let closed = false;
  let removed = false;

  Reflect.set(globalThis, "showSaveFilePicker", async () => ({
    async createWritable() {
      return {
        async write() {
          const err = new Error("No space left");
          err.name = "QuotaExceededError";
          throw err;
        },
        async close() {
          closed = true;
        },
        async abort(reason?: unknown) {
          abortReason = reason;
        },
      };
    },
    async getFile() {
      return { size: 0 };
    },
    async remove() {
      removed = true;
    },
  }));

  const saver = createBrowserFileSaver();
  await expect(
    saver.saveFileStream?.({
      chunks: chunksOf([new Uint8Array([1, 2, 3])]),
      fileName: "quota-fail.tbu",
    }),
  ).rejects.toThrow("No space left");

  expect(closed).toBe(false);
  expect(abortReason).toBeInstanceOf(Error);
  expect(removed).toBe(true);
});

test("createBrowserFileSaver.saveFileStream does not remove a non-empty file handle when a write fails", async () => {
  let removed = false;

  Reflect.set(globalThis, "showSaveFilePicker", async () => ({
    async createWritable() {
      return {
        async write() {
          throw new Error("disk full");
        },
        async close() {},
        async abort() {},
      };
    },
    async getFile() {
      return { size: 1024 };
    },
    async remove() {
      removed = true;
    },
  }));

  const saver = createBrowserFileSaver();
  await expect(
    saver.saveFileStream?.({
      chunks: chunksOf([new Uint8Array([1])]),
      fileName: "existing.tbu",
    }),
  ).rejects.toThrow("disk full");

  expect(removed).toBe(false);
});

test("createBrowserFileSaver.saveFileStream removes empty placeholder when createWritable rejects", async () => {
  let removed = false;

  Reflect.set(globalThis, "showSaveFilePicker", async () => ({
    async createWritable() {
      throw new Error("permission revoked");
    },
    async getFile() {
      return { size: 0 };
    },
    async remove() {
      removed = true;
    },
  }));

  const saver = createBrowserFileSaver();
  await expect(
    saver.saveFileStream?.({
      chunks: chunksOf([new Uint8Array([1])]),
      fileName: "locked.tbu",
    }),
  ).rejects.toThrow("permission revoked");

  expect(removed).toBe(true);
});

test("createBrowserFileSaver.saveFileStream falls back to chunked Blob download on SecurityError", async () => {
  const capturedBlobs: Blob[] = [];
  const createObjectUrl = spyOn(URL, "createObjectURL").mockImplementation(
    (obj) => {
      if (obj instanceof Blob) capturedBlobs.push(obj);
      return "blob:mock-url";
    },
  );
  const revokeObjectUrl = spyOn(URL, "revokeObjectURL").mockImplementation(
    () => undefined,
  );
  const clickSpy = spyOn(
    HTMLAnchorElement.prototype,
    "click",
  ).mockImplementation(() => undefined);

  Reflect.set(globalThis, "showSaveFilePicker", async () => {
    const err = new Error("User activation expired");
    err.name = "SecurityError";
    throw err;
  });

  try {
    const saver = createBrowserFileSaver();
    const outcome = await saver.saveFileStream?.({
      chunks: chunksOf([
        new Uint8Array([10, 20, 30]),
        new Uint8Array([40, 50]),
      ]),
      fileName: "fallback-backup.tbu",
      mimeType: "application/octet-stream",
      totalBytes: 5,
    });

    expect(outcome).toBe("saved");
    expect(capturedBlobs).toHaveLength(1);
    const blob = capturedBlobs[0];
    expect(blob?.type).toBe("application/octet-stream");
    expect([
      ...new Uint8Array(await (blob?.arrayBuffer() ?? new ArrayBuffer(0))),
    ]).toEqual([10, 20, 30, 40, 50]);
    expect(clickSpy).toHaveBeenCalledTimes(1);
  } finally {
    createObjectUrl.mockRestore();
    revokeObjectUrl.mockRestore();
    clickSpy.mockRestore();
  }
});

test("createBrowserFileSaver.saveFileStream uses chunked Blob download when showSaveFilePicker is absent", async () => {
  const capturedBlobs: Blob[] = [];
  const createObjectUrl = spyOn(URL, "createObjectURL").mockImplementation(
    (obj) => {
      if (obj instanceof Blob) capturedBlobs.push(obj);
      return "blob:mock-url";
    },
  );
  const revokeObjectUrl = spyOn(URL, "revokeObjectURL").mockImplementation(
    () => undefined,
  );
  const clickSpy = spyOn(
    HTMLAnchorElement.prototype,
    "click",
  ).mockImplementation(() => undefined);

  Reflect.deleteProperty(globalThis, "showSaveFilePicker");

  try {
    const saver = createBrowserFileSaver();
    const outcome = await saver.saveFileStream?.({
      chunks: chunksOf([new Uint8Array([1, 2]), new Uint8Array([3, 4, 5])]),
      fileName: "no-picker.tbu",
      mimeType: "application/octet-stream",
    });

    expect(outcome).toBe("saved");
    expect(capturedBlobs).toHaveLength(1);
    expect([
      ...new Uint8Array(
        await (capturedBlobs[0]?.arrayBuffer() ?? new ArrayBuffer(0)),
      ),
    ]).toEqual([1, 2, 3, 4, 5]);
    expect(clickSpy).toHaveBeenCalledTimes(1);
  } finally {
    createObjectUrl.mockRestore();
    revokeObjectUrl.mockRestore();
    clickSpy.mockRestore();
  }
});
