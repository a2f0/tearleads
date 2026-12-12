import { expect, test } from "bun:test";
import {
  bytes,
  createRenderer,
  createThumbnails,
  drawFromBytes,
  thumbnailRows,
  withDatabase,
} from "../../../../test/helpers/workflows/attachmentThumbnailFixtures";
import { createBlobByteSource } from "../../../data/blobs/blobContracts";
import {
  BLOB_THUMBNAIL_MAX_SOURCE_BYTES,
  type BlobThumbnailRenderer,
  type BlobThumbnailRuntime,
  blobThumbnailStorageKey,
  type ThumbnailDrawMeasurement,
} from "../../../data/blobs/blobThumbnails";
import { createMemoryBlobStore } from "../../../data/blobs/memoryBlobStore";
import { defaultDocumentProjectorRegistry } from "../../../data/documents/documentKinds";
import { createDomainScope } from "../../../data/shared/domainScope";
import type { DocumentsWorkflowRuntimeGroups } from "../runtime";
import {
  deleteAttachmentThumbnails,
  drawHeldAttachmentThumbnails,
  generateAttachmentThumbnails,
  readAttachmentThumbnail,
} from "./attachmentThumbnails";
import { reclaimDocumentOrphanBlobs } from "./orphanBlobReclaims";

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
      {
        mimeType: "image/svg+xml",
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

    await drawFromBytes({
      blobStore,
      execSql,
      mimeType: "application/pdf",
      storageKey: "broken",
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
    await drawFromBytes({
      blobStore,
      execSql,
      mimeType: "image/png",
      storageKey: "photo",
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

for (const thumbnailStoreFails of [false, true])
  test(`orphan reclaim deletes a source's thumbnails with its bytes (thumbnail store fails: ${thumbnailStoreFails})`, async () => {
    await withDatabase(async (execSql) => {
      const blobStore = createMemoryBlobStore();
      await blobStore.writeBytes("orphan", bytes(1));
      const { renderer } = createRenderer();
      const { thumbnails } = createThumbnails(renderer);
      const logs: string[] = [];
      await drawFromBytes({
        blobStore,
        execSql,
        mimeType: "image/png",
        storageKey: "orphan",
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
          log: (message) => logs.push(message),
          reportSecurityIncident: async () => undefined,
        },
      };
      if (thumbnailStoreFails)
        thumbnails.store.deleteBytes = async () => {
          throw new Error("thumbnail store unavailable");
        };

      await reclaimDocumentOrphanBlobs(runtime);

      // The cache never holds up reclaiming its source.
      expect(await blobStore.readBytes("orphan")).toBeNull();
      expect(
        await execSql("SELECT storage_key FROM document_orphan_blob_reclaims"),
      ).toEqual([]);
      expect(await thumbnailRows(execSql)).toEqual([]);
      expect(
        (await thumbnails.store.readBytes(
          blobThumbnailStorageKey("orphan", "small"),
        )) === null,
      ).toBe(!thumbnailStoreFails);
      expect(logs.some((message) => message.startsWith("Thumbnails:"))).toBe(
        thumbnailStoreFails,
      );
    });
  });

/** Draws one held source and returns its outcome and what it reported. */
async function drawReporting(input: {
  readonly byteLength?: number;
  readonly renderer: BlobThumbnailRenderer;
  readonly failStore?: boolean;
}) {
  let result: {
    readonly draws: ThumbnailDrawMeasurement[];
    readonly outcome: string;
    readonly rows: unknown[];
  } = { draws: [], outcome: "", rows: [] };
  await withDatabase(async (execSql) => {
    const blobStore = createMemoryBlobStore();
    await blobStore.writeBytes("source", bytes(1));
    const { thumbnails } = createThumbnails(input.renderer);
    if (input.failStore)
      thumbnails.store.writeBytes = async () => {
        throw new DOMException("The disk is full.", "QuotaExceededError");
      };
    const draws: ThumbnailDrawMeasurement[] = [];
    const outcome = await generateAttachmentThumbnails({
      blobStore,
      execSql,
      onDraw: (draw) => draws.push(draw),
      source: {
        mimeType: "image/png",
        source: {
          byteLength: input.byteLength ?? 1,
          read: async () => bytes(1),
        },
        storageKey: "source",
      },
      thumbnails,
    });
    result = { draws, outcome, rows: await thumbnailRows(execSql) };
  });
  return result;
}

test("each draw reports its outcome, and a failure leaves no record", async () => {
  const refusing = createRenderer(() => "refuse").renderer;
  const throwing = createRenderer(() => "throw").renderer;
  const unspecified = createRenderer(() => "unrenderable").renderer;
  const oneImage: BlobThumbnailRenderer = {
    render: async () => ({ images: [bytes(1)], mimeType: "image/webp" }),
  };
  const drawn = await drawReporting({ renderer: createRenderer().renderer });
  expect(drawn.outcome).toBe("ready");
  expect(drawn.draws).toEqual([
    expect.objectContaining({
      outcome: "drawn",
      sourceBytes: 1,
      sourceType: "image/png",
      thumbnailBytes: 2,
      thumbnailType: "image/webp",
    }),
  ]);
  const refusals = [
    [refusing, 1, "undecodable", "EncodingError"],
    [unspecified, 1, "unspecified", null],
    [oneImage, 1, "unusable", null],
    [refusing, BLOB_THUMBNAIL_MAX_SOURCE_BYTES + 1, "too-large", null],
  ] as const;
  for (const [renderer, byteLength, reason, errorName] of refusals) {
    const refused = await drawReporting({ byteLength, renderer });
    expect(refused.outcome).toBe("unrenderable");
    expect(refused.draws).toEqual([
      expect.objectContaining({ errorName, outcome: "refused", reason }),
    ]);
  }
  const renderFailure = await drawReporting({ renderer: throwing });
  expect(renderFailure.outcome).toBe("failed");
  expect(renderFailure.rows).toEqual([]);
  expect(renderFailure.draws).toEqual([
    expect.objectContaining({ outcome: "failed", stage: "render" }),
  ]);
  const storeFailure = await drawReporting({
    failStore: true,
    renderer: createRenderer().renderer,
  });
  expect(storeFailure.outcome).toBe("failed");
  expect(storeFailure.rows).toEqual([]);
  expect(storeFailure.draws).toEqual([
    expect.objectContaining({ outcome: "failed", stage: "store" }),
  ]);
});

test("a held source that cannot be opened is a failure to read it", async () => {
  await withDatabase(async (execSql) => {
    const blobStore = createMemoryBlobStore();
    blobStore.openByteSource = async () => {
      throw new Error("read failed");
    };
    const { renderer, requests } = createRenderer();
    const { thumbnails } = createThumbnails(renderer);
    const draws: ThumbnailDrawMeasurement[] = [];

    const outcome = await drawHeldAttachmentThumbnails({
      blobStore,
      execSql,
      mimeType: "application/pdf",
      onDraw: (draw) => draws.push(draw),
      storageKey: "source",
      thumbnails,
    });

    expect(outcome).toBe("failed");
    expect(requests).toEqual([]);
    expect(draws).toEqual([
      expect.objectContaining({
        outcome: "failed",
        sourceBytes: null,
        sourceType: "application/pdf",
        stage: "read",
      }),
    ]);
  });
});

test("a source read that fails while the renderer draws is a read failure", async () => {
  await withDatabase(async (execSql) => {
    const blobStore = createMemoryBlobStore();
    await blobStore.writeBytes("source", bytes(1));
    const readFailure = new Error("chunk for source-key-123 is corrupt");
    const reading: BlobThumbnailRenderer = {
      render: async ({ source }) => {
        await source.read(0, source.byteLength);
        return null;
      },
    };
    const { errors, thumbnails } = createThumbnails(reading);
    const run = thumbnails.startDraws("commit");

    const outcome = await generateAttachmentThumbnails({
      blobStore,
      execSql,
      onDraw: run.record,
      source: {
        mimeType: "image/png",
        source: {
          byteLength: 1,
          read: async () => {
            throw readFailure;
          },
        },
        storageKey: "source",
      },
      thumbnails,
    });

    expect(outcome).toBe("failed");
    expect(await thumbnailRows(execSql)).toEqual([]);
    expect(errors).toEqual([
      expect.stringMatching(
        /while reading it, .*a later pass tries again: Error$/,
      ),
    ]);
  });
});

test("a host that resolves something other than a rendering is refused", async () => {
  for (const [value, reason] of [
    ['"drawn"', "unspecified"],
    ["{}", "unusable"],
    ['{"images":null,"mimeType":"image/webp"}', "unusable"],
    ['{"images":[[1],[2]],"mimeType":"image/webp"}', "unusable"],
  ] as const) {
    const outcome = await drawReporting({
      renderer: { render: async () => JSON.parse(value) },
    });
    expect(outcome.outcome).toBe("unrenderable");
    expect(outcome.draws).toEqual([
      expect.objectContaining({ outcome: "refused", reason }),
    ]);
  }
});
