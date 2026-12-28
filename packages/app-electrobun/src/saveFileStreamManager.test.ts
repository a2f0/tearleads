import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativeBridgeHandler } from "./nativeBridgeHandler";
import { ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER } from "./nativeBridgeProtocol";
import {
  ELECTROBUN_NATIVE_SAVE_FILE_STREAM_ID_HEADER,
  ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS,
} from "./saveFileBridge";
import { SaveFileStreamManager } from "./saveFileStreamManager";

const ALLOWED_HOST = "127.0.0.1:3002";
const ALLOWED_ORIGIN = `http://${ALLOWED_HOST}`;
const TEST_TOKEN = "a".repeat(64);

let downloadsDir = "";

beforeEach(async () => {
  downloadsDir = await mkdtemp(join(tmpdir(), "tearleads-save-stream-"));
});

afterEach(async () => {
  if (downloadsDir) {
    await rm(downloadsDir, { force: true, recursive: true });
    downloadsDir = "";
  }
});

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeBridgeRequest(
  path: string,
  init: {
    readonly body?: BodyInit;
    readonly extraHeaders?: Record<string, string>;
    readonly token?: string;
  } = {},
): Request {
  const headers = new Headers({
    host: ALLOWED_HOST,
    origin: ALLOWED_ORIGIN,
    ...(init.token !== ""
      ? { [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]: init.token ?? TEST_TOKEN }
      : {}),
    ...init.extraHeaders,
  });
  return new Request(`${ALLOWED_ORIGIN}${path}`, {
    body: init.body,
    headers,
    method: "POST",
  });
}

test("streams a multi-megabyte multi-chunk archive end-to-end with byte-for-byte integrity and atomic non-overwriting commit", async () => {
  const revealed: string[] = [];
  const manager = new SaveFileStreamManager({
    downloadsDir,
    onRevealDownload: (path) => {
      revealed.push(path);
    },
  });
  const handle = createNativeBridgeHandler({
    authPolicy: {
      allowedHost: ALLOWED_HOST,
      allowedOrigin: ALLOWED_ORIGIN,
      token: TEST_TOKEN,
    },
    engineManager: null,
    saveFileStreamManager: manager,
  });

  // Pre-create the base filename to prove commit deconflicts without overwriting.
  const existingPath = join(downloadsDir, "vault-backup.tbu");
  await writeFile(existingPath, new Uint8Array([9, 9, 9]));

  const beginRes = await handle(
    makeBridgeRequest(ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.begin, {
      body: JSON.stringify({ fileName: "../../nested/vault-backup.tbu" }),
      extraHeaders: { "content-type": "application/json" },
    }),
  );
  expect(beginRes?.status).toBe(201);
  const beginJson = (await beginRes?.json()) as { streamId: string };
  expect(beginJson.streamId).toMatch(/^[0-9a-f]{32}$/u);

  // Stream 12 x 256 KiB = 3 MiB across sequential binary chunk requests.
  const chunkCount = 12;
  const chunkSize = 256 * 1024;
  const expectedHash = createHash("sha256");
  for (let i = 0; i < chunkCount; i += 1) {
    const chunk = new Uint8Array(chunkSize);
    chunk.fill((i * 37 + 13) & 0xff);
    expectedHash.update(chunk);
    const chunkRes = await handle(
      makeBridgeRequest(ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.chunk, {
        body: chunk,
        extraHeaders: {
          "content-type": "application/octet-stream",
          [ELECTROBUN_NATIVE_SAVE_FILE_STREAM_ID_HEADER]: beginJson.streamId,
        },
      }),
    );
    expect(chunkRes?.status).toBe(204);
  }

  const finishRes = await handle(
    makeBridgeRequest(ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.finish, {
      body: JSON.stringify({ streamId: beginJson.streamId }),
      extraHeaders: { "content-type": "application/json" },
    }),
  );
  expect(finishRes?.status).toBe(200);
  const finishJson = (await finishRes?.json()) as { path: string };
  expect(finishJson.path).toBe(join(downloadsDir, "vault-backup (1).tbu"));
  expect(revealed).toEqual([finishJson.path]);

  // Original file untouched; streamed file matches exact SHA-256; no .part left behind.
  expect([...(await readFile(existingPath))]).toEqual([9, 9, 9]);
  const streamedBytes = await readFile(finishJson.path);
  expect(streamedBytes.byteLength).toBe(chunkCount * chunkSize);
  expect(sha256Hex(streamedBytes)).toBe(expectedHash.digest("hex"));
  const entries = await readdir(downloadsDir);
  expect(entries.filter((name) => name.endsWith(".part"))).toEqual([]);
});

test("abort and manager.close clean up staged .part files and reject further chunks", async () => {
  const manager = new SaveFileStreamManager({ downloadsDir });
  const first = await manager.begin("aborted.tbu");
  await manager.appendChunk(first.streamId, new Uint8Array([1, 2, 3]));
  await manager.abort(first.streamId);
  // Second abort is idempotent.
  await manager.abort(first.streamId);

  await expect(
    manager.appendChunk(first.streamId, new Uint8Array([4])),
  ).rejects.toThrow("Unknown or closed file-save stream.");

  const second = await manager.begin("closed-on-exit.tbu");
  await manager.appendChunk(second.streamId, new Uint8Array([5, 6]));
  await manager.close();

  expect(await readdir(downloadsDir)).toEqual([]);
});

test("enforces active stream cap and sweeps expired idle sessions before rejecting", async () => {
  let clock = 1_000;
  const manager = new SaveFileStreamManager({
    downloadsDir,
    idleTtlMs: 100,
    maxActiveSessions: 2,
    now: () => clock,
  });

  await manager.begin("one.tbu");
  await manager.begin("two.tbu");
  await expect(manager.begin("three.tbu")).rejects.toThrow(
    "Too many active file-save streams.",
  );

  // Advance past idle TTL: begin sweeps both stale sessions and succeeds.
  clock += 200;
  const third = await manager.begin("three.tbu");
  const { path } = await manager.finish(third.streamId);
  expect(path).toBe(join(downloadsDir, "three.tbu"));
  expect(await readdir(downloadsDir)).toEqual(["three.tbu"]);
});

test("rejects unauthenticated requests and malformed stream IDs through the native bridge", async () => {
  const manager = new SaveFileStreamManager({ downloadsDir });
  const handle = createNativeBridgeHandler({
    authPolicy: {
      allowedHost: ALLOWED_HOST,
      allowedOrigin: ALLOWED_ORIGIN,
      token: TEST_TOKEN,
    },
    engineManager: null,
    saveFileStreamManager: manager,
  });

  const unauth = await handle(
    makeBridgeRequest(ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.begin, {
      body: JSON.stringify({ fileName: "a.tbu" }),
      token: "",
    }),
  );
  expect(unauth?.status).toBe(403);

  const badStreamId = await handle(
    makeBridgeRequest(ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.chunk, {
      body: new Uint8Array([1]),
      extraHeaders: {
        [ELECTROBUN_NATIVE_SAVE_FILE_STREAM_ID_HEADER]: "../escape",
      },
    }),
  );
  expect(badStreamId?.status).toBe(400);
});
