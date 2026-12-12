import { expect, test } from "bun:test";
import {
  bytes,
  createRenderer,
  createThumbnails,
  drawFromBytes,
  holdAttachments,
  insertPendingAttachment,
  insertProjectedAttachment,
  thumbnailRows,
  withDatabase,
} from "../../../../test/helpers/workflows/attachmentThumbnailFixtures";
import { blobThumbnailStorageKey } from "../../../data/blobs/blobThumbnails";
import { createMemoryBlobStore } from "../../../data/blobs/memoryBlobStore";
import { backfillAttachmentThumbnails } from "./attachmentThumbnailBackfill";
import { readAttachmentThumbnail } from "./attachmentThumbnails";

test("backfill draws held committed and pending sources without a record", async () => {
  await withDatabase(async (execSql) => {
    const blobStore = createMemoryBlobStore();
    await holdAttachments(execSql, blobStore, {
      "a-photo": "image/png",
      "b-pdf": "application/pdf",
      "c-text": "text/plain",
      // An SVG is a document, not pixels: recorded as unrenderable, never drawn.
      "c-vector": "image/svg+xml",
    });
    await blobStore.writeBytes("d-pending", bytes(1));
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
    await holdAttachments(execSql, blobStore, { "f-done": "image/png" });
    await execSql(
      "INSERT INTO blob_thumbnails (storage_key, status) VALUES ('f-done', 'unrenderable')",
    );
    const { renderer, requests } = createRenderer();
    const { thumbnails } = createThumbnails(renderer);
    const progress: Array<{ done: number; total: number }> = [];

    const result = await backfillAttachmentThumbnails({
      blobStore,
      execSql,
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
    await holdAttachments(execSql, blobStore, {
      a: "image/png",
      b: "image/png",
      c: "image/png",
    });
    const controller = new AbortController();
    const { renderer } = createRenderer(() => "throw");
    const { draws, errors, logs, thumbnails } = createThumbnails(renderer);

    const result = await backfillAttachmentThumbnails({
      blobStore,
      execSql,
      onProgress: ({ done }) => {
        if (done === 2) controller.abort();
      },
      signal: controller.signal,
      thumbnails,
    });

    expect(result).toEqual({ done: 2, total: 3 });
    // Failures leave no record, so a later pass tries them again.
    expect(await thumbnailRows(execSql)).toEqual([]);
    expect(
      draws.map((draw) => [draw.trigger, draw.outcome, draw.sourceType]),
    ).toEqual([
      ["backfill", "failed", "image/png"],
      ["backfill", "failed", "image/png"],
    ]);
    // Each failure is an error line naming the type and size, never the key.
    expect(errors).toHaveLength(2);
    for (const line of errors)
      expect(line).toMatch(
        /^Thumbnails: could not draw image\/png \(1 B\) while drawing it, after \d+ ms; a later pass tries again: Error: renderer crashed$/,
      );
    expect(logs).toEqual([
      expect.stringMatching(
        /^Thumbnails: A backfill pass drew 0 of 2 sources in \d+ ms; 0 not drawn, 2 failed\.$/,
      ),
    ]);
  });
});

test("a ready row whose file is gone is dropped, so a backfill draws it again", async () => {
  await withDatabase(async (execSql) => {
    const blobStore = createMemoryBlobStore();
    await holdAttachments(execSql, blobStore, { photo: "image/png" });
    const { renderer, requests } = createRenderer();
    const { changed, thumbnails } = createThumbnails(renderer);
    await drawFromBytes({
      blobStore,
      execSql,
      mimeType: "image/png",
      storageKey: "photo",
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
    await holdAttachments(execSql, blobStore, { photo: "image/png" });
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
    await holdAttachments(execSql, blobStore, {
      shouty: "IMAGE/PNG",
      vector: "image/SVG+XML; charset=utf-8",
      "pdf-params": "application/pdf; version=1.7",
    });
    const { renderer, requests } = createRenderer();
    const { thumbnails } = createThumbnails(renderer);
    const pass = () =>
      backfillAttachmentThumbnails({
        blobStore,
        execSql,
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
    await holdAttachments(execSql, blobStore, { photo: "image/png" });
    const controller = new AbortController();
    const { renderer } = createRenderer(() => {
      controller.abort();
      return "throw";
    });
    const { draws, errors, logs, thumbnails } = createThumbnails(renderer);

    await backfillAttachmentThumbnails({
      blobStore,
      execSql,
      signal: controller.signal,
      thumbnails,
    });

    expect([...draws, ...errors, ...logs]).toEqual([]);
  });
});
