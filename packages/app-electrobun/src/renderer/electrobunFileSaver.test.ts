import { expect, test } from "bun:test";
import {
  ELECTROBUN_NATIVE_SAVE_FILE_STREAM_ID_HEADER,
  ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS,
} from "../saveFileBridge";
import { createElectrobunFileSaver } from "./electrobunFileSaver";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

async function* chunksOf(
  parts: ReadonlyArray<Uint8Array<ArrayBuffer>>,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  for (const part of parts) {
    yield part;
  }
}

function makeStubBridge(options?: { readonly failOnChunkIndex?: number }) {
  const jsonCalls: { path: string; payload: unknown }[] = [];
  const binaryCalls: {
    body: Uint8Array;
    headers?: Readonly<Record<string, string>>;
    path: string;
  }[] = [];
  const noContentCalls: { path: string; payload: unknown }[] = [];

  const bridge: ElectrobunNativeBridgeClient = {
    async postBinary(path, body, headers) {
      const index = binaryCalls.length;
      binaryCalls.push({ body: body.slice(), headers, path });
      if (options?.failOnChunkIndex === index) {
        throw new Error("ENOSPC: no space left on device");
      }
      return new Uint8Array();
    },
    async postEmpty() {},
    async postJson(path, payload) {
      jsonCalls.push({ path, payload });
      if (path === ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.begin) {
        return { streamId: "0123456789abcdef0123456789abcdef" };
      }
      return { path: "/Users/test/Downloads/backup.tbu" };
    },
    async postJsonNoContent(path, payload) {
      noContentCalls.push({ path, payload });
    },
    async wipeStorage() {},
  };
  return { binaryCalls, bridge, jsonCalls, noContentCalls };
}

test("createElectrobunFileSaver.saveFileStream streams chunks over the native bridge and finishes", async () => {
  const { binaryCalls, bridge, jsonCalls, noContentCalls } = makeStubBridge();
  const saver = createElectrobunFileSaver(bridge);

  const outcome = await saver.saveFileStream?.({
    chunks: chunksOf([
      new Uint8Array([1, 2, 3]),
      new Uint8Array(0),
      new Uint8Array([4, 5]),
    ]),
    fileName: "backup.tbu",
    mimeType: "application/octet-stream",
  });

  expect(outcome).toBe("saved");
  expect(jsonCalls).toEqual([
    {
      path: ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.begin,
      payload: { fileName: "backup.tbu" },
    },
    {
      path: ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.finish,
      payload: { streamId: "0123456789abcdef0123456789abcdef" },
    },
  ]);
  expect(binaryCalls).toHaveLength(2);
  expect(binaryCalls[0]?.headers).toEqual({
    [ELECTROBUN_NATIVE_SAVE_FILE_STREAM_ID_HEADER]:
      "0123456789abcdef0123456789abcdef",
  });
  expect([...(binaryCalls[0]?.body ?? [])]).toEqual([1, 2, 3]);
  expect([...(binaryCalls[1]?.body ?? [])]).toEqual([4, 5]);
  expect(noContentCalls).toEqual([]);
});

test("createElectrobunFileSaver.saveFileStream aborts the server stream when a chunk write fails", async () => {
  const { bridge, noContentCalls } = makeStubBridge({ failOnChunkIndex: 1 });
  const saver = createElectrobunFileSaver(bridge);

  await expect(
    saver.saveFileStream?.({
      chunks: chunksOf([new Uint8Array([1]), new Uint8Array([2])]),
      fileName: "full.tbu",
    }),
  ).rejects.toThrow("ENOSPC");

  expect(noContentCalls).toEqual([
    {
      path: ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.abort,
      payload: { streamId: "0123456789abcdef0123456789abcdef" },
    },
  ]);
});

test("createElectrobunFileSaver.saveFileStream aborts the server stream when the chunk producer throws", async () => {
  const { bridge, noContentCalls } = makeStubBridge();
  const saver = createElectrobunFileSaver(bridge);
  async function* failingChunks(): AsyncGenerator<Uint8Array<ArrayBuffer>> {
    yield new Uint8Array([1, 2]);
    throw new Error("engine read failed");
  }

  await expect(
    saver.saveFileStream?.({
      chunks: failingChunks(),
      fileName: "broken.tbu",
    }),
  ).rejects.toThrow("engine read failed");

  expect(noContentCalls).toEqual([
    {
      path: ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.abort,
      payload: { streamId: "0123456789abcdef0123456789abcdef" },
    },
  ]);
});

test("createElectrobunFileSaver.saveFileStream skips opening a server stream when producer fails before first chunk", async () => {
  const { bridge, jsonCalls, noContentCalls } = makeStubBridge();
  const saver = createElectrobunFileSaver(bridge);
  const failingBeforeFirstChunk: AsyncIterable<Uint8Array<ArrayBuffer>> = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          throw new Error("staging failed before first chunk");
        },
      };
    },
  };

  await expect(
    saver.saveFileStream?.({
      chunks: failingBeforeFirstChunk,
      fileName: "never-started.tbu",
    }),
  ).rejects.toThrow("staging failed before first chunk");

  expect(jsonCalls).toEqual([]);
  expect(noContentCalls).toEqual([]);
});
