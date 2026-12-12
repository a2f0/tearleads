import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { waitFor } from "../../../test/helpers/data/waitFor";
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

async function createHarness(thumbnails: Thumbnails, lines: string[] = []) {
  const { close, execSql } = await createTestExecSql("thumbnails-facade");
  await sqlDocumentsPersistence.ensureSchema(execSql);
  const blobStore = createMemoryBlobStore();
  const thumbnailStore = createMemoryBlobStore();
  thumbnails.bindRuntime({
    log: (message) => lines.push(message),
    logError: (message) => lines.push(`error: ${message}`),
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

/** Runs a test against a ready harness, then disposes and closes it. */
async function withHarness(
  thumbnails: Thumbnails,
  run: () => Promise<void>,
  lines: string[] = [],
): Promise<void> {
  const { close } = await createHarness(thumbnails, lines);
  try {
    await run();
  } finally {
    thumbnails.dispose();
    await close();
  }
}

function untilIdle(thumbnails: Thumbnails): Promise<void> {
  return waitFor(
    () => thumbnails.backfill.status === "idle",
    "Expected the backfill to finish.",
    2_000,
  );
}

test("a ready database backfills, reports progress, and serves the result", async () => {
  const thumbnails = new Thumbnails(renderer);
  await withHarness(thumbnails, async () => {
    const statuses: string[] = [];
    const changed: Array<string | null> = [];
    thumbnails.subscribe(() => statuses.push(thumbnails.backfill.status));
    thumbnails.subscribeChanges((storageKey) => changed.push(storageKey));

    thumbnails.databaseChanged("db-1");
    await untilIdle(thumbnails);

    expect(statuses.at(0)).toBe("running");
    expect(statuses.at(-1)).toBe("idle");
    // The database opening may change every read; then the drawn source.
    expect(changed).toEqual([null, "photo"]);
    expect(await thumbnails.read("photo", "small")).toEqual({
      bytes: new Uint8Array([192]),
      mimeType: "image/webp",
    });
    // The same database again changes nothing; closing it changes every read.
    thumbnails.databaseChanged("db-1");
    expect(changed).toEqual([null, "photo"]);
    thumbnails.databaseChanged(null);
    expect(changed).toEqual([null, "photo", null]);
  });
});

test("the setting off draws nothing until it is turned back on", async () => {
  const thumbnails = new Thumbnails(renderer);
  thumbnails.setEnabled(false);
  await withHarness(thumbnails, async () => {
    thumbnails.databaseChanged("db-1");
    expect(thumbnails.backfill).toEqual({ status: "off" });
    expect(thumbnails.runtimeFor(createMemoryBlobStore()).isEnabled()).toBe(
      false,
    );
    expect(await thumbnails.read("photo", "small")).toBeNull();

    thumbnails.setEnabled(true);
    await untilIdle(thumbnails);
    expect(await thumbnails.read("photo", "large")).not.toBeNull();
  });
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

// The app disposes the client at every identity change and keeps using it.
test("dispose stops the pass under way, and the next database draws again", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holding: BlobThumbnailRenderer = {
    render: async (request) => {
      await held;
      return renderer.render(request);
    },
  };
  const thumbnails = new Thumbnails(holding);
  await withHarness(thumbnails, async () => {
    thumbnails.databaseChanged("db-1");
    expect(thumbnails.backfill.status).toBe("running");
    thumbnails.dispose();
    expect(thumbnails.backfill).toEqual({ status: "idle" });
    release();

    const statuses: string[] = [];
    thumbnails.subscribe(() => statuses.push(thumbnails.backfill.status));
    thumbnails.setEnabled(false);
    expect(statuses).toEqual(["off"]);
    thumbnails.dispose();
    expect(thumbnails.backfill).toEqual({ status: "off" });
    thumbnails.setEnabled(true);
    expect(statuses.slice(0, 2)).toEqual(["off", "running"]);
    thumbnails.databaseChanged("db-2");
    await untilIdle(thumbnails);
    expect(await thumbnails.read("photo", "small")).not.toBeNull();
  });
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
  // Draws queued from now on belong to the next database.
  expect(runtime.scopeSignal().aborted).toBe(false);
});

test("each draw is announced and logged through the host's log", async () => {
  const failing: BlobThumbnailRenderer = {
    render: async () => {
      throw new Error("No 2D canvas for a thumbnail.");
    },
  };
  for (const [drawer, outcome, line] of [
    [renderer, "drawn", /^Thumbnails: drew image\/png \(3 B\) in \d+ ms/],
    [
      failing,
      "failed",
      /^error: Thumbnails: could not draw image\/png \(3 B\) while drawing it, .*: Error$/,
    ],
  ] as const) {
    const thumbnails = new Thumbnails(drawer);
    const lines: string[] = [];
    const draws: Array<[string, string]> = [];
    thumbnails.subscribeDraws((draw) =>
      draws.push([draw.trigger, draw.outcome]),
    );
    await withHarness(
      thumbnails,
      async () => {
        thumbnails.databaseChanged("db-1");
        await untilIdle(thumbnails);
      },
      lines,
    );
    expect(draws).toEqual([["backfill", outcome]]);
    expect(lines).toEqual([expect.stringMatching(line)]);
  }
});

test("a backfill that stops logs only the error's name", async () => {
  const thumbnails = new Thumbnails(renderer);
  const lines: string[] = [];
  thumbnails.bindRuntime({
    log: (message) => lines.push(message),
    logError: (message) => lines.push(`error: ${message}`),
    workflowInput: () => ({
      infra: {
        blobStore: createMemoryBlobStore(),
        dbStatus: "ready",
        documentProjectors: defaultDocumentProjectorRegistry,
        execSql: async () => {
          throw new Error("no such table near storage key photo-key-42");
        },
        thumbnails: thumbnails.runtimeFor(createMemoryBlobStore()),
      },
    }),
  });
  try {
    thumbnails.databaseChanged("db-1");
    await untilIdle(thumbnails);
    expect(lines).toEqual(["error: Thumbnails: backfill stopped: Error"]);
  } finally {
    thumbnails.dispose();
  }
});
