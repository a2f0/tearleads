import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import type { BlobStore } from "../../data/blobs/blobContracts";
import type { BlobThumbnailRenderer } from "../../data/blobs/blobThumbnails";
import { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
import { defaultDocumentProjectorRegistry } from "../../data/documents/documentKinds";
import { sqlDocumentsPersistence } from "../../data/persistence/documents/documentsPersistence";
import { Blobs } from "./index";
import { Thumbnails } from "./thumbnails";

const renderer: BlobThumbnailRenderer = {
  render: async ({ edges }) => ({
    images: edges.map((edge) => new Uint8Array([edge % 256])),
    mimeType: "image/webp",
  }),
};

function waitFor(condition: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      if (condition()) resolve();
      else if (Date.now() - started > 2_000)
        reject(new Error("timed out waiting for the backfill"));
      else setTimeout(check, 5);
    };
    check();
  });
}

async function createHarness(thumbnails: Thumbnails) {
  const { close, execSql } = await createTestExecSql("thumbnails-facade");
  await sqlDocumentsPersistence.ensureSchema(execSql);
  const blobStore = createMemoryBlobStore();
  const thumbnailStore = createMemoryBlobStore();
  thumbnails.bindRuntime({
    log: () => undefined,
    workflowInput: () => ({
      infra: {
        blobStore,
        dbStatus: "ready",
        documentProjectors: defaultDocumentProjectorRegistry,
        execSql,
        thumbnails: thumbnails.runtimeFor(thumbnailStore),
      },
    }),
  });
  await blobStore.writeBytes("photo", new Uint8Array([1, 2, 3]));
  await execSql(
    `INSERT INTO document_attachment_blob_projection (
      local_id, slot_id, storage_key, mime_type, byte_length, content_sha256,
      updated_at
    ) VALUES ('doc', 'slot', 'photo', 'image/png', 3, hex(zeroblob(32)), '')`,
  );
  return { close, execSql };
}

test("a ready database backfills, reports progress, and serves the result", async () => {
  const thumbnails = new Thumbnails(renderer);
  const { close } = await createHarness(thumbnails);
  try {
    const statuses: string[] = [];
    const changed: string[] = [];
    thumbnails.subscribe(() => statuses.push(thumbnails.backfill.status));
    thumbnails.subscribeChanges((storageKey) => changed.push(storageKey));

    thumbnails.databaseChanged("db-1");
    await waitFor(() => thumbnails.backfill.status === "idle");

    expect(statuses.at(0)).toBe("running");
    expect(statuses.at(-1)).toBe("idle");
    expect(changed).toEqual(["photo"]);
    expect(await thumbnails.read("photo", "small")).toEqual({
      bytes: new Uint8Array([192]),
      mimeType: "image/webp",
    });
  } finally {
    thumbnails.dispose();
    await close();
  }
});

test("the setting off draws nothing until it is turned back on", async () => {
  const thumbnails = new Thumbnails(renderer);
  thumbnails.setEnabled(false);
  const { close } = await createHarness(thumbnails);
  try {
    thumbnails.databaseChanged("db-1");
    expect(thumbnails.backfill).toEqual({ status: "off" });
    expect(thumbnails.runtimeFor(createMemoryBlobStore()).isEnabled()).toBe(
      false,
    );
    expect(await thumbnails.read("photo", "small")).toBeNull();

    thumbnails.setEnabled(true);
    await waitFor(() => thumbnails.backfill.status === "idle");
    expect(await thumbnails.read("photo", "large")).not.toBeNull();
  } finally {
    thumbnails.dispose();
    await close();
  }
});

test("a host without a renderer keeps the setting but never draws", () => {
  const thumbnails = new Thumbnails(null);
  let notified = 0;
  thumbnails.subscribe(() => {
    notified += 1;
  });
  thumbnails.databaseChanged("db-1");
  expect(thumbnails.enabled).toBe(true);
  expect(thumbnails.backfill).toEqual({ status: "off" });
  expect(thumbnails.runtimeFor(createMemoryBlobStore()).renderer).toBeNull();

  thumbnails.setEnabled(false);
  expect(thumbnails.enabled).toBe(false);
  expect(thumbnails.backfill).toEqual({ status: "off" });
  expect(notified).toBe(1);
});

test("each identity's thumbnails live in their own namespace", () => {
  const namespaces: string[] = [];
  const blobs = new Blobs(undefined, (namespace): BlobStore => {
    namespaces.push(namespace);
    return createMemoryBlobStore();
  });

  blobs.useIdentityNamespace("fingerprint");

  expect(namespaces).toEqual(["fingerprint", "fingerprint.thumbnails"]);
  expect(blobs.thumbnailStore).not.toBe(blobs.store);
  blobs.useEphemeralStore();
  expect(blobs.thumbnailStore).not.toBe(blobs.store);
});

test("a host-supplied store keeps the thumbnails beside the attachments", () => {
  const store = createMemoryBlobStore();
  const blobs = new Blobs(store);
  expect(blobs.thumbnailStore).toBe(store);
});

test("after dispose no pass starts and listeners hear nothing", () => {
  const thumbnails = new Thumbnails(renderer);
  let notified = 0;
  thumbnails.subscribe(() => {
    notified += 1;
  });
  thumbnails.dispose();
  thumbnails.databaseChanged("db-1");
  thumbnails.setEnabled(false);
  thumbnails.setEnabled(true);
  expect(thumbnails.backfill).toEqual({ status: "waiting" });
  expect(notified).toBe(0);
});

test("a setting or database change, or dispose, ends the drawing scope", () => {
  const thumbnails = new Thumbnails(renderer);
  const runtime = thumbnails.runtimeFor(createMemoryBlobStore());
  const scopes = [runtime.scopeSignal()];
  thumbnails.databaseChanged("db-1");
  const opened = runtime.scopeSignal();
  scopes.push(opened);
  // The same database again keeps the scope.
  thumbnails.databaseChanged("db-1");
  expect(runtime.scopeSignal()).toBe(opened);
  thumbnails.setEnabled(false);
  scopes.push(runtime.scopeSignal());
  thumbnails.dispose();
  expect(scopes.map((scope) => scope.aborted)).toEqual([true, true, true]);
  expect(runtime.scopeSignal().aborted).toBe(true);
});
