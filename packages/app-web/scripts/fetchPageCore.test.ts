import { expect, test } from "bun:test";
import {
  fetchPageCore,
  PAGE_CORE_REQUEST,
} from "../src/page-core/fetchPageCore";

/** The smallest valid module: the magic number and the version. */
const EMPTY_MODULE = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
const URL_PATH = "/tearleads-core-test.wasm";

function wasmResponse(contentType = "application/wasm") {
  return new Response(EMPTY_MODULE, {
    headers: { "content-type": contentType },
  });
}

/** Answers each request with the next step, and records what was asked. */
function scriptedFetch(steps: readonly (() => Response)[]) {
  const requests: (RequestInit | undefined)[] = [];
  const waits: number[] = [];
  const run = () =>
    fetchPageCore(URL_PATH, {
      fetch: async (url, init) => {
        expect(url).toBe(URL_PATH);
        const step = steps[requests.length];
        requests.push(init);
        if (!step) throw new Error("Unexpected request.");
        return step();
      },
      wait: async (delayMs) => {
        waits.push(delayMs);
      },
    });
  return { requests, run, waits };
}

const offline = () => {
  throw new TypeError("Failed to fetch");
};
const missing = () => new Response(null, { status: 404 });

test("compiles the file from one plain request, which can reuse the preload", async () => {
  const { requests, run, waits } = scriptedFetch([wasmResponse]);
  expect(await run()).toBeInstanceOf(WebAssembly.Module);
  expect(requests).toEqual([PAGE_CORE_REQUEST]);
  expect(waits).toEqual([]);
});

test("retries a dropped connection and a missing file past the HTTP cache", async () => {
  const { requests, run, waits } = scriptedFetch([
    offline,
    missing,
    wasmResponse,
  ]);
  expect(await run()).toBeInstanceOf(WebAssembly.Module);
  const reload = { ...PAGE_CORE_REQUEST, cache: "reload" } as const;
  expect(requests).toEqual([PAGE_CORE_REQUEST, reload, reload]);
  expect(waits).toEqual([500, 2_000]);
});

test.each(["application/octet-stream", "application/wasm; charset=utf-8", ""])(
  "compiles a file served as %p without another request",
  async (contentType) => {
    const { requests, run } = scriptedFetch([() => wasmResponse(contentType)]);
    expect(await run()).toBeInstanceOf(WebAssembly.Module);
    expect(requests).toHaveLength(1);
  },
);

test("gives up after the last retry and reports the last error", async () => {
  const page = () =>
    new Response("<!doctype html>", {
      headers: { "content-type": "text/html" },
    });
  const damaged = scriptedFetch([page, page, page, page]);
  await expect(damaged.run()).rejects.toBeInstanceOf(WebAssembly.CompileError);
  expect(damaged.waits).toEqual([500, 2_000, 4_000]);

  const gone = scriptedFetch([offline, offline, offline, missing]);
  await expect(gone.run()).rejects.toThrow(
    "The page core request failed (404).",
  );
});
