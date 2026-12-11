import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  type BlobBytes,
  createBlobByteSource,
} from "../../../data/blobs/blobContracts";
import {
  BLOB_THUMBNAIL_MAX_SOURCE_BYTES,
  type BlobThumbnailRenderer,
  type BlobThumbnailRenderRequest,
  type BlobThumbnailRuntime,
  blobThumbnailStorageKey,
} from "../../../data/blobs/blobThumbnails";
import { createMemoryBlobStore } from "../../../data/blobs/memoryBlobStore";
import { defaultDocumentProjectorRegistry } from "../../../data/documents/documentKinds";
import { ensureBlobThumbnailTables } from "../../../data/persistence/documents/attachmentThumbnailRows";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { createDomainScope } from "../../../data/shared/domainScope";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import type { DocumentsWorkflowRuntimeGroups } from "../runtime";
import { backfillAttachmentThumbnails } from "./attachmentThumbnailBackfill";
import {
  deleteAttachmentThumbnails,
  generateAttachmentThumbnails,
  readAttachmentThumbnail,
} from "./attachmentThumbnails";
import { reclaimDocumentOrphanBlobs } from "./orphanBlobReclaims";

const NOW = "2026-12-11T00:00:00.000Z";

function bytes(...values: number[]): BlobBytes {
  return new Uint8Array(values);
}

/** Draws one image per edge whose single byte is the edge's index plus one. */
function createRenderer(
  draw: (
    request: BlobThumbnailRenderRequest,
  ) => "draw" | "unrenderable" | "throw" = () => "draw",
) {
  const requests: BlobThumbnailRenderRequest[] = [];
  const renderer: BlobThumbnailRenderer = {
    render: async (request) => {
      requests.push(request);
      const outcome = draw(request);
      if (outcome === "throw") throw new Error("renderer crashed");
      if (outcome === "unrenderable") return null;
      return {
        images: request.edges.map((_, index) => bytes(index + 1)),
        mimeType: "image/webp",
      };
    },
  };
  return { renderer, requests };
}

function createThumbnails(
  renderer: BlobThumbnailRenderer | null,
  enabled = true,
) {
  const changed: string[] = [];
  const thumbnails: BlobThumbnailRuntime = {
    isEnabled: () => enabled,
    notifyChanged: (storageKey) => changed.push(storageKey),
    renderer,
    store: createMemoryBlobStore(),
  };
  return { changed, thumbnails };
}

async function withDatabase(
  run: (execSql: ExecSql) => Promise<void>,
): Promise<void> {
  const { close, execSql } = await createTestExecSql("attachment-thumbnails");
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    await ensureBlobThumbnailTables(execSql);
    await run(execSql);
  } finally {
    await close();
  }
}

async function insertProjectedAttachment(
  execSql: ExecSql,
  input: { storageKey: string; mimeType: string | null; detached?: boolean },
): Promise<void> {
  await execSql(
    `INSERT INTO document_attachment_blob_projection (
      local_id, slot_id, blob_id, storage_key, mime_type, byte_length,
      content_sha256, updated_at, detached_at
    ) VALUES (?, ?, NULL, ?, ?, 1, hex(zeroblob(32)), ?, ?)`,
    [
      `doc-${input.storageKey}`,
      "slot",
      input.storageKey,
      input.mimeType,
      NOW,
      input.detached ? NOW : null,
    ],
  );
}

async function insertPendingAttachment(
  execSql: ExecSql,
  input: { storageKey: string; mimeType: string },
): Promise<void> {
  await execSql(
    `INSERT INTO document_pending_attachments (
      local_id, slot_id, name, mime_type, storage_key, byte_length,
      content_sha256, created_at
    ) VALUES (?, 'slot', 'file', ?, ?, 1, hex(zeroblob(32)), ?)`,
    [`doc-${input.storageKey}`, input.mimeType, input.storageKey, NOW],
  );
}

function thumbnailRows(execSql: ExecSql) {
  return execSql(
    "SELECT storage_key, status, mime_type FROM blob_thumbnails ORDER BY storage_key",
  );
}

test("draws every size, records the encoding, and tells readers", async () => {
  await withDatabase(async (execSql) => {
    const blobStore = createMemoryBlobStore();
    await blobStore.writeBytes("photo", bytes(9, 9, 9));
    const { renderer, requests } = createRenderer();
    const { changed, thumbnails } = createThumbnails(renderer);

    const outcome = await generateAttachmentThumbnails({
      blobStore,
      execSql,
      source: {
        mimeType: "image/jpeg",
        source: createBlobByteSource(bytes(9, 9, 9)),
        storageKey: "photo",
      },
      thumbnails,
    });

    expect(outcome).toBe("ready");
    expect(requests.map((request) => request.edges)).toEqual([[192, 640]]);
    expect(
      await thumbnails.store.readBytes(
        blobThumbnailStorageKey("photo", "small"),
      ),
    ).toEqual(bytes(1));
    expect(
      await thumbnails.store.readBytes(
        blobThumbnailStorageKey("photo", "large"),
      ),
    ).toEqual(bytes(2));
    expect(await thumbnailRows(execSql)).toEqual([
      { mime_type: "image/webp", status: "ready", storage_key: "photo" },
    ]);
    expect(changed).toEqual(["photo"]);
    expect(
      await readAttachmentThumbnail({
        execSql,
        size: "large",
        storageKey: "photo",
        thumbnails,
      }),
    ).toEqual({ bytes: bytes(2), mimeType: "image/webp" });
  });
});

test("draws nothing while the setting is off, without a renderer, or for other types", async () => {
  await withDatabase(async (execSql) => {
    const blobStore = createMemoryBlobStore();
    await blobStore.writeBytes("source", bytes(1));
    const source = createBlobByteSource(bytes(1));
    const { renderer, requests } = createRenderer();
    const cases: Array<{
      mimeType: string | null;
      thumbnails: BlobThumbnailRuntime | undefined;
    }> = [
      {
        mimeType: "image/png",
        thumbnails: createThumbnails(renderer, false).thumbnails,
      },
      { mimeType: "image/png", thumbnails: createThumbnails(null).thumbnails },
      { mimeType: "image/png", thumbnails: undefined },
      {
        mimeType: "text/plain",
        thumbnails: createThumbnails(renderer).thumbnails,
      },
      { mimeType: null, thumbnails: createThumbnails(renderer).thumbnails },
    ];

    for (const { mimeType, thumbnails } of cases) {
      expect(
        await generateAttachmentThumbnails({
          blobStore,
          execSql,
          source: { mimeType, source, storageKey: "source" },
          thumbnails,
        }),
      ).toBe("skipped");
    }
    expect(requests).toEqual([]);
  });
});

test("records a source the renderer cannot draw, or one too large, as unrenderable", async () => {
  await withDatabase(async (execSql) => {
    const blobStore = createMemoryBlobStore();
    await blobStore.writeBytes("broken", bytes(1));
    await blobStore.writeBytes("huge", bytes(1));
    const { renderer, requests } = createRenderer(() => "unrenderable");
    const { changed, thumbnails } = createThumbnails(renderer);

    await generateAttachmentThumbnails({
      blobStore,
      execSql,
      source: {
        mimeType: "application/pdf",
        source: createBlobByteSource(bytes(1)),
        storageKey: "broken",
      },
      thumbnails,
    });
    await generateAttachmentThumbnails({
      blobStore,
      execSql,
      source: {
        mimeType: "image/png",
        source: {
          byteLength: BLOB_THUMBNAIL_MAX_SOURCE_BYTES + 1,
          read: async () => bytes(),
        },
        storageKey: "huge",
      },
      thumbnails,
    });

    // The oversized source never reaches the renderer.
    expect(requests).toHaveLength(1);
    expect(await thumbnailRows(execSql)).toEqual([
      { mime_type: null, status: "unrenderable", storage_key: "broken" },
      { mime_type: null, status: "unrenderable", storage_key: "huge" },
    ]);
    expect(changed).toEqual([]);
    expect(
      await readAttachmentThumbnail({
        execSql,
        size: "small",
        storageKey: "broken",
        thumbnails,
      }),
    ).toBeNull();
  });
});

test("stores no thumbnails for a source whose bytes are already gone", async () => {
  await withDatabase(async (execSql) => {
    const { renderer } = createRenderer();
    const { thumbnails } = createThumbnails(renderer);

    const outcome = await generateAttachmentThumbnails({
      blobStore: createMemoryBlobStore(),
      execSql,
      source: {
        mimeType: "image/png",
        source: createBlobByteSource(bytes(1)),
        storageKey: "reclaimed",
      },
      thumbnails,
    });

    expect(outcome).toBe("skipped");
    expect(await thumbnailRows(execSql)).toEqual([]);
    expect(
      await thumbnails.store.readBytes(
        blobThumbnailStorageKey("reclaimed", "small"),
      ),
    ).toBeNull();
  });
});

test("deleting a source's thumbnails removes the row and every size", async () => {
  await withDatabase(async (execSql) => {
    const blobStore = createMemoryBlobStore();
    await blobStore.writeBytes("photo", bytes(1));
    const { renderer } = createRenderer();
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

    await deleteAttachmentThumbnails({
      execSql,
      storageKey: "photo",
      thumbnails,
    });

    expect(await thumbnailRows(execSql)).toEqual([]);
    for (const size of ["small", "large"] as const)
      expect(
        await thumbnails.store.readBytes(
          blobThumbnailStorageKey("photo", size),
        ),
      ).toBeNull();
    expect(changed).toEqual(["photo", "photo"]);

    // Nothing was left to delete, so readers are not told again.
    await deleteAttachmentThumbnails({
      execSql,
      storageKey: "photo",
      thumbnails,
    });
    expect(changed).toEqual(["photo", "photo"]);
  });
});

test("backfill draws held committed and pending sources without a record", async () => {
  await withDatabase(async (execSql) => {
    const blobStore = createMemoryBlobStore();
    for (const key of ["a-photo", "b-pdf", "c-text", "d-pending", "f-done"])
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
    expect(result).toEqual({ done: 4, total: 4 });
    expect(progress.at(0)).toEqual({ done: 0, total: 4 });
    expect(
      (await thumbnailRows(execSql)).map(({ status, storage_key }) => [
        storage_key,
        status,
      ]),
    ).toEqual([
      ["a-photo", "ready"],
      ["b-pdf", "ready"],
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

test("orphan reclaim deletes a source's thumbnails with its bytes", async () => {
  await withDatabase(async (execSql) => {
    const blobStore = createMemoryBlobStore();
    await blobStore.writeBytes("orphan", bytes(1));
    const { renderer } = createRenderer();
    const { thumbnails } = createThumbnails(renderer);
    await generateAttachmentThumbnails({
      blobStore,
      execSql,
      source: {
        mimeType: "image/png",
        source: createBlobByteSource(bytes(1)),
        storageKey: "orphan",
      },
      thumbnails,
    });
    await execSql(
      "INSERT INTO document_orphan_blob_reclaims (storage_key) VALUES ('orphan')",
    );
    const runtime: DocumentsWorkflowRuntimeGroups = {
      auth: {
        defaultOrganizationId: null,
        isAuthenticated: false,
        organizationId: null,
        userId: null,
      },
      crypto: {
        encapsulationKeyPair: null,
        signingFingerprint: null,
        signingKeyPair: null,
      },
      infra: {
        blobStore,
        dbStatus: "ready",
        documentProjectors: defaultDocumentProjectorRegistry,
        execSql,
        thumbnails,
      },
      state: {
        containerId: null,
        domainScope: createDomainScope(),
        events: [],
        online: false,
      },
      util: {
        log: () => undefined,
        reportSecurityIncident: async () => undefined,
      },
    };

    await reclaimDocumentOrphanBlobs(runtime);

    expect(await blobStore.readBytes("orphan")).toBeNull();
    expect(await thumbnailRows(execSql)).toEqual([]);
    expect(
      await thumbnails.store.readBytes(
        blobThumbnailStorageKey("orphan", "small"),
      ),
    ).toBeNull();
  });
});
