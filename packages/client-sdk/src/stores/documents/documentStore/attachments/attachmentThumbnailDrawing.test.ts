import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { createRemoteHistoryRuntime } from "../../../../../test/helpers/workflows/remoteHistoryRuntime";
import type { BlobBytes } from "../../../../data/blobs/blobContracts";
import type {
  BlobThumbnailRenderer,
  BlobThumbnailRuntime,
} from "../../../../data/blobs/blobThumbnails";
import { createMemoryBlobStore } from "../../../../data/blobs/memoryBlobStore";
import { addDocumentAttachments } from "../../../../data/documents/documentContent";
import { sqlDocumentsPersistence } from "../../../../data/persistence/documents/documentsPersistence";
import type { ExecSql } from "../../../../data/sqlite/sqlSchema";
import { defaultDocumentsPersistence } from "../../../../workflows/documents";
import type { DocumentsRuntime } from "../../types";
import {
  createRemoteHistoryFixture,
  noopDocumentStorePersistenceEffects,
} from "../documentStore.testFixtures";
import { createDocumentStore } from "../index";
import {
  ensureDeferredBirthSchema,
  offlineAttachRuntime,
} from "../initialization/deferredInitialUpdate.testFixtures";
import { createDocumentStoreState } from "../state";
import { hydrateAttachmentBlobs } from "./attachmentHydration";
import { settledAttachmentThumbnails } from "./attachmentThumbnailDrawing";

/**
 * A renderer that records each draw, held until `gate` resolves, in a scope
 * that `scope` aborts.
 */
function createThumbnails(
  gate: Promise<void> = Promise.resolve(),
  scope = new AbortController(),
): {
  drawn: string[];
  thumbnails: BlobThumbnailRuntime;
} {
  const drawn: string[] = [];
  const renderer: BlobThumbnailRenderer = {
    render: async ({ edges, mimeType }) => {
      await gate;
      drawn.push(mimeType);
      return {
        images: edges.map(() => new Uint8Array([7])),
        mimeType: "image/webp",
      };
    },
  };
  return {
    drawn,
    thumbnails: {
      isEnabled: () => true,
      notifyChanged: () => undefined,
      renderer,
      scopeSignal: () => scope.signal,
      store: createMemoryBlobStore(),
    },
  };
}

async function readyThumbnailKeys(execSql: ExecSql): Promise<string[]> {
  const rows = await execSql(
    "SELECT storage_key FROM blob_thumbnails WHERE status = 'ready' ORDER BY storage_key",
  );
  return rows.map(({ storage_key }) => String(storage_key));
}

function file(name: string, mimeType: string, bytes: BlobBytes) {
  return { bytes, mimeType, name };
}

test("attaching files draws thumbnails for images, not other types", async () => {
  const { close, execSql } = await createTestExecSql("thumbnail-upload");
  try {
    await ensureDeferredBirthSchema(execSql);
    const { drawn, thumbnails } = createThumbnails();
    const runtime = offlineAttachRuntime({
      blobStore: createMemoryBlobStore(),
      canAttach: true,
      execSql,
    });
    const store = createDocumentStore(
      "thumbnail-note",
      { ...runtime, infra: { ...runtime.infra, thumbnails } },
      defaultDocumentsPersistence,
      null,
      "",
      "note",
    );
    expect(await store.ensureInitialized()).toBe(true);

    await store.attachFiles([
      file("photo.png", "image/png", new Uint8Array([1, 2])),
      file("notes.txt", "text/plain", new Uint8Array([3])),
    ]);
    await settledAttachmentThumbnails(thumbnails);

    const photo = store
      .getSnapshot()
      .attachments.find((attachment) => attachment.name === "photo.png");
    const photoKey =
      photo && store.getSnapshot().attachmentStorageKeyBySlotId[photo.slotId];
    expect(drawn).toEqual(["image/png"]);
    expect(await readyThumbnailKeys(execSql)).toEqual([photoKey ?? "missing"]);
  } finally {
    close();
  }
});

test("an attach resolves without waiting for its thumbnails to be drawn", async () => {
  const { close, execSql } = await createTestExecSql("thumbnail-upload-gate");
  try {
    await ensureDeferredBirthSchema(execSql);
    const gate = Promise.withResolvers<void>();
    const { drawn, thumbnails } = createThumbnails(gate.promise);
    const runtime = offlineAttachRuntime({
      blobStore: createMemoryBlobStore(),
      canAttach: true,
      execSql,
    });
    const store = createDocumentStore(
      "thumbnail-gated-note",
      { ...runtime, infra: { ...runtime.infra, thumbnails } },
      defaultDocumentsPersistence,
      null,
      "",
      "note",
    );
    expect(await store.ensureInitialized()).toBe(true);

    await store.attachFiles([
      file("photo.png", "image/png", new Uint8Array([1])),
    ]);
    expect(drawn).toEqual([]);
    expect(await readyThumbnailKeys(execSql)).toEqual([]);

    gate.resolve();
    await settledAttachmentThumbnails(thumbnails);
    expect(drawn).toEqual(["image/png"]);
    expect(await readyThumbnailKeys(execSql)).toHaveLength(1);
  } finally {
    close();
  }
});

test("a slot attachment draws its thumbnail", async () => {
  const { close, execSql } = await createTestExecSql("thumbnail-slot-upload");
  try {
    await ensureDeferredBirthSchema(execSql);
    const { drawn, thumbnails } = createThumbnails();
    const runtime = offlineAttachRuntime({
      blobStore: createMemoryBlobStore(),
      canAttach: true,
      execSql,
    });
    const store = createDocumentStore(
      "thumbnail-pdf",
      { ...runtime, infra: { ...runtime.infra, thumbnails } },
      defaultDocumentsPersistence,
      null,
      "",
      "pdf",
    );
    expect(await store.ensureInitialized()).toBe(true);

    const slotId = "document";
    await store.replaceAttachment(
      slotId,
      file("report.pdf", "application/pdf", new Uint8Array([4])),
    );
    await settledAttachmentThumbnails(thumbnails);

    expect(drawn).toEqual(["application/pdf"]);
    expect(await readyThumbnailKeys(execSql)).toEqual([
      store.getSnapshot().attachmentStorageKeyBySlotId[slotId] ?? "missing",
    ]);
  } finally {
    close();
  }
});

test("a downloaded attachment is drawn once its copy is committed", async () => {
  const { close, execSql } = await createTestExecSql("thumbnail-hydration");
  try {
    await sqlDocumentsPersistence.ensureSchema(execSql);
    const fixture = await createRemoteHistoryFixture();
    const { drawn, thumbnails } = createThumbnails();
    const intent = {
      byteLength: 4,
      contentSha256: "1".repeat(64),
      mimeType: "image/jpeg",
      name: "portrait.jpg",
      slotId: "portrait",
    };
    const baseRuntime = createRemoteHistoryRuntime({ execSql, fixture });
    // Stands in for a verified download of the served binding.
    baseRuntime.blobAttachments.hydrateDocumentAttachmentBlobs = async (
      input,
    ) => {
      input.onBindingsChecked?.();
      return [
        {
          attachment: intent,
          binding: { blobId: "served-blob" },
          bytes: new Uint8Array([1, 1, 1, 1]),
          contentSha256: intent.contentSha256,
          storageKey: "served-copy",
        },
      ] as Awaited<
        ReturnType<
          DocumentsRuntime["blobAttachments"]["hydrateDocumentAttachmentBlobs"]
        >
      >;
    };
    const runtime: DocumentsRuntime = {
      ...baseRuntime,
      infra: {
        ...baseRuntime.infra,
        blobStore: createMemoryBlobStore(),
        thumbnails,
      },
    };
    const documentId = fixture.writerProjection.documentId;
    const state = createDocumentStoreState(
      "local-document",
      runtime,
      sqlDocumentsPersistence,
      noopDocumentStorePersistenceEffects,
      documentId,
    );
    const record = {
      accessEpoch: 1,
      containerId: "people",
      documentId,
      id: state.localId,
      snapshotEndVersion: "stored-frontier",
      text: "",
      title: "Portrait",
    };
    await sqlDocumentsPersistence.saveDocument(execSql, record);
    state.record = record;
    state.doc = fixture.remoteDocument;
    addDocumentAttachments(state.doc, [intent]);

    await hydrateAttachmentBlobs(state, state.doc, record, {});
    await settledAttachmentThumbnails(thumbnails);

    expect(drawn).toEqual(["image/jpeg"]);
    expect(await readyThumbnailKeys(execSql)).toEqual(["served-copy"]);
  } finally {
    close();
  }
});

test("draws queued before the scope ends write nothing", async () => {
  const { close, execSql } = await createTestExecSql("thumbnail-scope-end");
  try {
    await ensureDeferredBirthSchema(execSql);
    const gate = Promise.withResolvers<void>();
    const scope = new AbortController();
    const { drawn, thumbnails } = createThumbnails(gate.promise, scope);
    const runtime = offlineAttachRuntime({
      blobStore: createMemoryBlobStore(),
      canAttach: true,
      execSql,
    });
    const store = createDocumentStore(
      "thumbnail-scoped-note",
      { ...runtime, infra: { ...runtime.infra, thumbnails } },
      defaultDocumentsPersistence,
      null,
      "",
      "note",
    );
    expect(await store.ensureInitialized()).toBe(true);

    await store.attachFiles([
      file("first.png", "image/png", new Uint8Array([1])),
      file("second.png", "image/png", new Uint8Array([2])),
    ]);
    // The setting or the database changes while the first is being drawn.
    scope.abort();
    gate.resolve();
    await settledAttachmentThumbnails(thumbnails);

    expect(drawn).toEqual(["image/png"]);
    expect(await readyThumbnailKeys(execSql)).toEqual([]);
  } finally {
    close();
  }
});
