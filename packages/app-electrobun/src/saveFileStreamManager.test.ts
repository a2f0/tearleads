import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { closeSync } from "node:fs";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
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

function makeBridgeHandler(
  saveFileStreamManager: SaveFileStreamManager | null,
) {
  return createNativeBridgeHandler({
    authPolicy: {
      allowedHost: ALLOWED_HOST,
      allowedOrigin: ALLOWED_ORIGIN,
      token: TEST_TOKEN,
    },
    engineManager: null,
    saveFileStreamManager,
  });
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
  const handle = makeBridgeHandler(manager);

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
  const handle = makeBridgeHandler(manager);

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

test("reclaims orphaned crash-leftover .part files, enforces concurrent begin cap, and commits without overwrite when link is unsupported", async () => {
  // 1) Orphaned `.tearleads-download-<32hex>.part` older than idleTtlMs is swept on begin, while unrelated files stay untouched.
  const stalePart = join(
    downloadsDir,
    `.tearleads-download-${"b".repeat(32)}.part`,
  );
  const unrelatedFile = join(downloadsDir, "keep-me.txt");
  await writeFile(stalePart, new Uint8Array([1, 2, 3]));
  await writeFile(unrelatedFile, new Uint8Array([4, 5]));
  const past = new Date(Date.now() - 60_000);
  await utimes(stalePart, past, past);

  // 2) Concurrent `begin()` calls cannot overshoot `maxActiveSessions`.
  const exdevLink = async () => {
    const err = Object.assign(new Error("cross-device link not permitted"), {
      code: "EXDEV",
    });
    throw err;
  };
  const manager = new SaveFileStreamManager({
    downloadsDir,
    idleTtlMs: 1_000,
    linkFile: exdevLink,
    maxActiveSessions: 2,
  });

  const results = await Promise.allSettled([
    manager.begin("race.tbu"),
    manager.begin("race.tbu"),
    manager.begin("race.tbu"),
  ]);
  const fulfilled = results.filter((entry) => entry.status === "fulfilled");
  const rejected = results.filter((entry) => entry.status === "rejected");
  expect(fulfilled).toHaveLength(2);
  expect(rejected).toHaveLength(1);

  // Stale orphan was removed, unrelated file survived.
  const remaining = await readdir(downloadsDir);
  expect(remaining).toContain("keep-me.txt");
  expect(remaining).not.toContain(`.tearleads-download-${"b".repeat(32)}.part`);
  await manager.close();

  // 3) Unsupported-link fallback reserves target exclusively and deconflicts without overwriting.
  const existingTarget = join(downloadsDir, "exdev.tbu");
  await writeFile(existingTarget, new Uint8Array([9, 9]));
  const { streamId } = await manager.begin("exdev.tbu");
  await manager.appendChunk(streamId, new Uint8Array([7, 8]));
  const finished = await manager.finish(streamId);
  expect(finished.path).toBe(join(downloadsDir, "exdev (1).tbu"));
  expect([...(await readFile(existingTarget))]).toEqual([9, 9]);
  expect([...(await readFile(finished.path))]).toEqual([7, 8]);
  await manager.close();
});

test("closeSync removes active .part files without GC FileHandle errors and bridge maps 503, 413, and 507", async () => {
  const manager = new SaveFileStreamManager({ downloadsDir });
  const { streamId } = await manager.begin("exit-cleanup.tbu");
  await manager.appendChunk(streamId, new Uint8Array([1, 2, 3]));
  manager.closeSync();
  Bun.gc(true);
  expect(await readdir(downloadsDir)).toEqual([]);

  const unavailableHandle = makeBridgeHandler(null);
  const unavailRes = await unavailableHandle(
    makeBridgeRequest(ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.begin, {
      body: JSON.stringify({ fileName: "a.tbu" }),
    }),
  );
  expect(unavailRes?.status).toBe(503);

  const oversizedHandle = makeBridgeHandler(manager);
  const oversizedRes = await oversizedHandle(
    makeBridgeRequest(ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.chunk, {
      body: new Uint8Array([1]),
      extraHeaders: {
        "content-length": String(20 * 1024 * 1024),
        [ELECTROBUN_NATIVE_SAVE_FILE_STREAM_ID_HEADER]: "c".repeat(32),
      },
    }),
  );
  expect(oversizedRes?.status).toBe(413);

  const diskFullStub = Object.create(
    SaveFileStreamManager.prototype,
  ) as SaveFileStreamManager;
  diskFullStub.appendChunk = async () => {
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
      code: "ENOSPC",
    });
  };
  const diskFullRes = await makeBridgeHandler(diskFullStub)(
    makeBridgeRequest(ELECTROBUN_NATIVE_SAVE_FILE_STREAM_PATHS.chunk, {
      body: new Uint8Array([1]),
      extraHeaders: {
        [ELECTROBUN_NATIVE_SAVE_FILE_STREAM_ID_HEADER]: "d".repeat(32),
      },
    }),
  );
  expect(diskFullRes?.status).toBe(507);
  expect(await diskFullRes?.text()).toContain("ENOSPC");
});

test("invalidates and cleans up a stream session after an appendChunk write failure so finish returns 404", async () => {
  const manager = new SaveFileStreamManager({ downloadsDir });
  const { streamId } = await manager.begin("corrupt.tbu");
  // Force the underlying numeric fd closed to trigger an EBADF write failure.
  const sessionsMap = Reflect.get(manager, "sessions") as Map<
    string,
    { fd: number | null }
  >;
  const fd = sessionsMap.get(streamId)?.fd;
  if (typeof fd === "number") {
    closeSync(fd);
  }

  await expect(
    manager.appendChunk(streamId, new Uint8Array([1, 2, 3])),
  ).rejects.toThrow();

  await expect(manager.finish(streamId)).rejects.toThrow(
    "Unknown or closed file-save stream.",
  );
  expect(await readdir(downloadsDir)).toEqual([]);
});
