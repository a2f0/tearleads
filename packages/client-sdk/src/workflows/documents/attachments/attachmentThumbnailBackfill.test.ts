import { expect, test } from "bun:test";
import {
  bytes,
  createRenderer,
  createThumbnails,
  insertPendingAttachment,
  insertProjectedAttachment,
  thumbnailRows,
  withDatabase,
} from "../../../../test/helpers/workflows/attachmentThumbnailFixtures";
import { createBlobByteSource } from "../../../data/blobs/blobContracts";
import { blobThumbnailStorageKey } from "../../../data/blobs/blobThumbnails";
import { createMemoryBlobStore } from "../../../data/blobs/memoryBlobStore";
import { backfillAttachmentThumbnails } from "./attachmentThumbnailBackfill";
import {
  generateAttachmentThumbnails,
  readAttachmentThumbnail,
} from "./attachmentThumbnails";

test("backfill draws held committed and pending sources without a record", async () => {
  await withDatabase(async (execSql) => {
    const blobStore = createMemoryBlobStore();
    for (const key of [
      "a-photo",
      "b-pdf",
      "c-text",
      "c-vector",
      "d-pending",
      "f-done",
    ])
      await blobStore.writeBytes(key, bytes(1));
    await insertProjectedAttachment(execSql, {
      mimeType: "image/png",
      storageKey: "a-photo",
    });
    await insertProjectedAttachment(execSql, {
      mimeType: "application/pdf",
      storageKey: "b-pdf",
    });
    await insertProjectedAttachment(execSql, {
      mimeType: "text/plain",
      storageKey: "c-text",
    });
    // An SVG is a document, not pixels: recorded as unrenderable, never drawn.
    await insertProjectedAttachment(execSql, {
      mimeType: "image/svg+xml",
      storageKey: "c-vector",
    });
    await insertPendingAttachment(execSql, {
      mimeType: "image/heic",
      storageKey: "d-pending",
    });
    // Not held yet: hydrating it will draw it.
    await insertProjectedAttachment(execSql, {
      mimeType: "image/png",
      storageKey: "e-not-held",
    });
    await insertProjectedAttachment(execSql, {
      detached: true,
      mimeType: "image/png",
      storageKey: "g-detached",
    });
    await insertProjectedAttachment(execSql, {
      mimeType: "image/png",
      storageKey: "f-done",
    });
    await execSql(
      "INSERT INTO blob_thumbnails (storage_key, status) VALUES ('f-done', 'unrenderable')",
    );
    const { renderer, requests } = createRenderer();
    const { thumbnails } = createThumbnails(renderer);
    const progress: Array<{ done: number; total: number }> = [];

    const result = await backfillAttachmentThumbnails({
      blobStore,
      execSql,
      log: () => undefined,
      onProgress: (update) => progress.push(update),
      signal: new AbortController().signal,
      thumbnails,
    });

    expect(requests.map((request) => request.mimeType)).toEqual([
      "image/png",
      "application/pdf",
      "image/heic",
    ]);
    expect(result).toEqual({ done: 5, total: 5 });
    expect(progress.at(0)).toEqual({ done: 0, total: 5 });
    expect(
      (await thumbnailRows(execSql)).map(({ status, storage_key }) => [
        storage_key,
        status,
      ]),
    ).toEqual([
      ["a-photo", "ready"],
      ["b-pdf", "ready"],
      ["c-vector", "unrenderable"],
      ["d-pending", "ready"],
      ["f-done", "unrenderable"],
    ]);
  });
});

test("backfill passes over a renderer failure and stops when aborted", async () => {
  await withDatabase(async (execSql) => {
    const blobStore = createMemoryBlobStore();
    for (const key of ["a", "b", "c"]) {
      await blobStore.writeBytes(key, bytes(1));
      await insertProjectedAttachment(execSql, {
        mimeType: "image/png",
        storageKey: key,
      });
    }
    const controller = new AbortController();
    const { renderer } = createRenderer(() => "throw");
    const { thumbnails } = createThumbnails(renderer);
    const logs: string[] = [];

    const result = await backfillAttachmentThumbnails({
      blobStore,
      execSql,
      log: (message) => logs.push(message),
      onProgress: ({ done }) => {
        if (done === 2) controller.abort();
      },
      signal: controller.signal,
      thumbnails,
    });

    expect(result).toEqual({ done: 2, total: 3 });
    // Failures leave no record, so a later pass tries them again.
    expect(await thumbnailRows(execSql)).toEqual([]);
    expect(logs).toEqual([
      "Thumbnails: could not draw a: renderer crashed",
      "Thumbnails: 2 sources could not be drawn this pass.",
    ]);
  });
});

test("a ready row whose file is gone is dropped, so a backfill draws it again", async () => {
  await withDatabase(async (execSql) => {
    const blobStore = createMemoryBlobStore();
    await blobStore.writeBytes("photo", bytes(1));
    await insertProjectedAttachment(execSql, {
      mimeType: "image/png",
      storageKey: "photo",
    });
    const { renderer, requests } = createRenderer();
    const { changed, thumbnails } = createThumbnails(renderer);
    await generateAttachmentThumbnails({
      blobStore,
      execSql,
      source: {
        mimeType: "image/png",
        source: createBlobByteSource(bytes(1)),
        storageKey: "photo",
      },
      thumbnails,
    });
    await thumbnails.store.deleteBytes(
      blobThumbnailStorageKey("photo", "small"),
    );

    expect(
      await readAttachmentThumbnail({
        execSql,
        size: "small",
        storageKey: "photo",
        thumbnails,
      }),
    ).toBeNull();
    expect(await thumbnailRows(execSql)).toEqual([]);
    // Drawn, then dropped: readers of the other size hear both.
    expect(changed).toEqual(["photo", "photo"]);

    await backfillAttachmentThumbnails({
      blobStore,
      execSql,
      log: () => undefined,
      signal: new AbortController().signal,
      thumbnails,
    });
    expect(requests).toHaveLength(2);
    expect(
      await readAttachmentThumbnail({
        execSql,
        size: "small",
        storageKey: "photo",
        thumbnails,
      }),
    ).not.toBeNull();
  });
});

test("a render the pass no longer wants is handed the signal and discarded", async () => {
  await withDatabase(async (execSql) => {
    const blobStore = createMemoryBlobStore();
    await blobStore.writeBytes("photo", bytes(1));
    await insertProjectedAttachment(execSql, {
      mimeType: "image/png",
      storageKey: "photo",
    });
    const controller = new AbortController();
    // The setting is turned off, or the database changes, mid-render.
    const { renderer, requests } = createRenderer(() => {
      controller.abort();
      return "draw";
    });
    const { thumbnails } = createThumbnails(renderer);

    await backfillAttachmentThumbnails({
      blobStore,
      execSql,
      log: () => undefined,
      signal: controller.signal,
      thumbnails,
    });

    expect(requests.map((request) => request.signal)).toEqual([
      controller.signal,
    ]);
    expect(await thumbnailRows(execSql)).toEqual([]);
    expect(
      await thumbnails.store.readBytes(
        blobThumbnailStorageKey("photo", "small"),
      ),
    ).toBeNull();
  });
});

test("backfill draws by the normalized type and records rejected types once", async () => {
  await withDatabase(async (execSql) => {
    const blobStore = createMemoryBlobStore();
    for (const key of ["shouty", "vector", "pdf-params"])
      await blobStore.writeBytes(key, bytes(1));
    await insertProjectedAttachment(execSql, {
      mimeType: "IMAGE/PNG",
      storageKey: "shouty",
    });
    await insertProjectedAttachment(execSql, {
      mimeType: "image/SVG+XML; charset=utf-8",
      storageKey: "vector",
    });
    await insertProjectedAttachment(execSql, {
      mimeType: "application/pdf; version=1.7",
      storageKey: "pdf-params",
    });
    const { renderer, requests } = createRenderer();
    const { thumbnails } = createThumbnails(renderer);
    const pass = () =>
      backfillAttachmentThumbnails({
        blobStore,
        execSql,
        log: () => undefined,
        signal: new AbortController().signal,
        thumbnails,
      });

    expect(await pass()).toEqual({ done: 3, total: 3 });
    expect(requests.map((request) => request.mimeType)).toEqual([
      "application/pdf",
      "image/png",
    ]);
    expect(
      (await thumbnailRows(execSql)).map(({ status, storage_key }) => [
        storage_key,
        status,
      ]),
    ).toEqual([
      ["pdf-params", "ready"],
      ["shouty", "ready"],
      ["vector", "unrenderable"],
    ]);
    // Nothing is listed again.
    expect(await pass()).toEqual({ done: 0, total: 0 });
  });
});

test("a renderer that stops for an aborted pass is not a failure", async () => {
  await withDatabase(async (execSql) => {
    const blobStore = createMemoryBlobStore();
    await blobStore.writeBytes("photo", bytes(1));
    await insertProjectedAttachment(execSql, {
      mimeType: "image/png",
      storageKey: "photo",
    });
    const controller = new AbortController();
    const { renderer } = createRenderer(() => {
      controller.abort();
      return "throw";
    });
    const { thumbnails } = createThumbnails(renderer);
    const logs: string[] = [];

    await backfillAttachmentThumbnails({
      blobStore,
      execSql,
      log: (message) => logs.push(message),
      signal: controller.signal,
      thumbnails,
    });

    expect(logs).toEqual([]);
  });
});
