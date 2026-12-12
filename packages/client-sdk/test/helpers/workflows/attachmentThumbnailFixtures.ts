import { createTestExecSql } from "@tearleads/test-utils";
import {
  type BlobBytes,
  type BlobStore,
  createBlobByteSource,
} from "../../../src/data/blobs/blobContracts";
import type {
  BlobThumbnailRenderer,
  BlobThumbnailRenderRequest,
  BlobThumbnailRuntime,
  ThumbnailDraw,
} from "../../../src/data/blobs/blobThumbnails";
import { createMemoryBlobStore } from "../../../src/data/blobs/memoryBlobStore";
import { ensureBlobThumbnailTables } from "../../../src/data/persistence/documents/attachmentThumbnailRows";
import { sqlDocumentsPersistence } from "../../../src/data/persistence/documents/documentsPersistence";
import type { ExecSql } from "../../../src/data/sqlite/sqlSchema";
import { generateAttachmentThumbnails } from "../../../src/workflows/documents/attachments/attachmentThumbnails";
import { createThumbnailDrawRun } from "../../../src/workflows/documents/attachments/thumbnailDrawLog";

const NOW = "2026-12-11T00:00:00.000Z";

export function bytes(...values: number[]): BlobBytes {
  return new Uint8Array(values);
}

/** Draws one image per edge whose single byte is the edge's index plus one. */
export function createRenderer(
  draw: (
    request: BlobThumbnailRenderRequest,
  ) => "draw" | "refuse" | "unrenderable" | "throw" = () => "draw",
) {
  const requests: BlobThumbnailRenderRequest[] = [];
  const renderer: BlobThumbnailRenderer = {
    render: async (request) => {
      requests.push(request);
      const outcome = draw(request);
      if (outcome === "throw") throw new Error("renderer crashed");
      if (outcome === "unrenderable") return null;
      if (outcome === "refuse")
        return { errorName: "EncodingError", refused: "undecodable" };
      return {
        images: request.edges.map((_, index) => bytes(index + 1)),
        mimeType: "image/webp",
      };
    },
  };
  return { renderer, requests };
}

/**
 * A thumbnail runtime over a memory store. Its runs log through the real draw
 * log into `logs` and `errors`, and announce each draw in `draws`.
 */
export function createThumbnails(
  renderer: BlobThumbnailRenderer | null,
  enabled = true,
) {
  const changed: string[] = [];
  const draws: ThumbnailDraw[] = [];
  const errors: string[] = [];
  const logs: string[] = [];
  const thumbnails: BlobThumbnailRuntime = {
    isEnabled: () => enabled,
    notifyChanged: (storageKey) => changed.push(storageKey),
    renderer,
    scopeSignal: () => new AbortController().signal,
    startDraws: (trigger) =>
      createThumbnailDrawRun(trigger, {
        log: (message) => logs.push(message),
        logError: (message) => errors.push(message),
        notify: (draw) => draws.push(draw),
      }),
    store: createMemoryBlobStore(),
  };
  return { changed, draws, errors, logs, thumbnails };
}

export async function withDatabase(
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

export async function insertProjectedAttachment(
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

export async function insertPendingAttachment(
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

export function thumbnailRows(execSql: ExecSql) {
  return execSql(
    "SELECT storage_key, status, mime_type FROM blob_thumbnails ORDER BY storage_key",
  );
}

/** Committed attachments, by storage key and type, whose bytes are held. */
export async function holdAttachments(
  execSql: ExecSql,
  blobStore: BlobStore,
  attachments: Record<string, string>,
): Promise<void> {
  for (const [storageKey, mimeType] of Object.entries(attachments)) {
    await blobStore.writeBytes(storageKey, bytes(1));
    await insertProjectedAttachment(execSql, { mimeType, storageKey });
  }
}

/** Draws a source's thumbnails from a one-byte copy in hand. */
export function drawFromBytes(input: {
  readonly blobStore: BlobStore;
  readonly execSql: ExecSql;
  readonly mimeType: string;
  readonly storageKey: string;
  readonly thumbnails: BlobThumbnailRuntime;
}) {
  const { blobStore, execSql, mimeType, storageKey, thumbnails } = input;
  return generateAttachmentThumbnails({
    blobStore,
    execSql,
    source: { mimeType, source: createBlobByteSource(bytes(1)), storageKey },
    thumbnails,
  });
}
