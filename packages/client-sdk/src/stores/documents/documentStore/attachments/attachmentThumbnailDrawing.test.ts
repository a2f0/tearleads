import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { createRemoteHistoryRuntime } from "../../../../../test/helpers/workflows/remoteHistoryRuntime";
import type { BlobBytes } from "../../../../data/blobs/blobContracts";
import type {
  BlobThumbnailRenderer,
  BlobThumbnailRuntime,
  ThumbnailDraw,
} from "../../../../data/blobs/blobThumbnails";
import { createMemoryBlobStore } from "../../../../data/blobs/memoryBlobStore";
import { addDocumentAttachments } from "../../../../data/documents/documentContent";
import { sqlDocumentsPersistence } from "../../../../data/persistence/documents/documentsPersistence";
import type { ExecSql } from "../../../../data/sqlite/sqlSchema";
import {
  createThumbnailDrawRun,
  defaultDocumentsPersistence,
} from "../../../../workflows/documents";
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
 * that `scope` aborts. Its runs log into `lines` and announce into `draws`.
 */
function createThumbnails(
  gate: Promise<void> = Promise.resolve(),
  scope = new AbortController(),
): {
  draws: ThumbnailDraw[];
  drawn: string[];
  lines: string[];
  thumbnails: BlobThumbnailRuntime;
} {
  const draws: ThumbnailDraw[] = [];
  const drawn: string[] = [];
  const lines: string[] = [];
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
    draws,
    drawn,
    lines,
    thumbnails: {
      isEnabled: () => true,
      notifyChanged: () => undefined,
      renderer,
      scopeSignal: () => scope.signal,
      startDraws: (trigger) =>
        createThumbnailDrawRun(trigger, {
          log: (message) => lines.push(message),
          logError: (message) => lines.push(message),
          notify: (draw) => draws.push(draw),
        }),
      store: createMemoryBlobStore(),
    },
  };
}

/** An offline document store of `kind` that draws through a recording renderer. */
async function openThumbnailStore(
  dbName: string,
  options: {
    /** Replaces parts of the recording runtime. */
    readonly adapt?: (base: BlobThumbnailRuntime) => BlobThumbnailRuntime;
    readonly gate?: Promise<void>;
    readonly kind: string;
    readonly localId: string;
    readonly scope?: AbortController;
  },
) {
  const { close, execSql } = await createTestExecSql(dbName);
  await ensureDeferredBirthSchema(execSql);
  const recording = createThumbnails(options.gate, options.scope);
  const { draws, drawn, lines } = recording;
  const thumbnails =
    options.adapt?.(recording.thumbnails) ?? recording.thumbnails;
  const runtime = offlineAttachRuntime({
    blobStore: createMemoryBlobStore(),
    canAttach: true,
    execSql,
  });
  const store = createDocumentStore(
    options.localId,
    { ...runtime, infra: { ...runtime.infra, thumbnails } },
    defaultDocumentsPersistence,
    null,
    "",
    options.kind,
  );
  expect(await store.ensureInitialized()).toBe(true);
  return { close, draws, drawn, execSql, lines, store, thumbnails };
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
  const { close, drawn, execSql, lines, store, thumbnails } =
    await openThumbnailStore("thumbnail-upload", {
      kind: "note",
      localId: "thumbnail-note",
    });
  try {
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
    // A run of one draw logs that draw alone: its type and size, never the
    // file's name or storage key.
    expect(lines).toEqual([
      expect.stringMatching(
        /^Thumbnails: drew image\/png \(2 B\) in \d+ ms: render \d+ ms, store \d+ ms; 2 B of image\/webp\.$/,
      ),
    ]);
  } finally {
    close();
  }
});

test("an attach resolves without waiting for its thumbnails to be drawn", async () => {
  const gate = Promise.withResolvers<void>();
  const { close, draws, drawn, execSql, lines, store, thumbnails } =
    await openThumbnailStore("thumbnail-upload-gate", {
      kind: "note",
      localId: "thumbnail-gated-note",
      gate: gate.promise,
    });
  try {
    await store.attachFiles([
      file("photo.png", "image/png", new Uint8Array([1])),
    ]);
    expect(drawn).toEqual([]);
    expect(await readyThumbnailKeys(execSql)).toEqual([]);
    // Queued while the first waits: the two are one run, ending in a summary.
    await store.attachFiles([
      file("second.jpg", "image/jpeg", new Uint8Array([2, 2])),
    ]);

    gate.resolve();
    await settledAttachmentThumbnails(thumbnails);
    expect(drawn).toEqual(["image/png", "image/jpeg"]);
    expect(await readyThumbnailKeys(execSql)).toHaveLength(2);
    expect(
      draws.map((draw) => [draw.trigger, draw.outcome, draw.sourceType]),
    ).toEqual([
      ["commit", "drawn", "image/png"],
      ["commit", "drawn", "image/jpeg"],
    ]);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toMatch(
      /^Thumbnails: Uploads and downloads drew 2 of 2 sources in \d+ ms; 0 not drawn, 0 failed\. image\/jpeg: 1 drawn, median \d+ ms, slowest \d+ ms\. image\/png: 1 drawn, median \d+ ms, slowest \d+ ms\.$/,
    );
    for (const line of lines) expect(line).not.toMatch(/photo|second/);
  } finally {
    close();
  }
});

test("a slot attachment draws its thumbnail", async () => {
  const { close, drawn, execSql, store, thumbnails } = await openThumbnailStore(
    "thumbnail-slot-upload",
    { kind: "pdf", localId: "thumbnail-pdf" },
  );
  try {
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
  const gate = Promise.withResolvers<void>();
  const scope = new AbortController();
  const { close, draws, drawn, execSql, lines, store, thumbnails } =
    await openThumbnailStore("thumbnail-scope-end", {
      kind: "note",
      localId: "thumbnail-scoped-note",
      gate: gate.promise,
      scope,
    });
  try {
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
    // Cancelled draws are not draws.
    expect(draws).toEqual([]);
    expect(lines).toEqual([]);
  } finally {
    close();
  }
});

test("a host logger that throws loses its lines, never the queue", async () => {
  const fail = () => {
    throw new Error("logger failed");
  };
  const { close, execSql, store, thumbnails } = await openThumbnailStore(
    "thumbnail-throwing-log",
    {
      adapt: (base) => ({
        ...base,
        startDraws: (trigger) =>
          createThumbnailDrawRun(trigger, {
            log: fail,
            logError: fail,
            notify: fail,
          }),
      }),
      kind: "note",
      localId: "thumbnail-throwing-note",
    },
  );
  try {
    await store.attachFiles([
      file("a.png", "image/png", new Uint8Array([1])),
      file("b.png", "image/png", new Uint8Array([2])),
    ]);
    await settledAttachmentThumbnails(thumbnails);
    await store.attachFiles([file("c.png", "image/png", new Uint8Array([3]))]);
    await settledAttachmentThumbnails(thumbnails);
    expect(await readyThumbnailKeys(execSql)).toHaveLength(3);
  } finally {
    close();
  }
});

test("draws from a new scope start a new run", async () => {
  const gate = Promise.withResolvers<void>();
  let scope = new AbortController();
  const { close, lines, store, thumbnails } = await openThumbnailStore(
    "thumbnail-scope-runs",
    {
      adapt: (base) => ({ ...base, scopeSignal: () => scope.signal }),
      gate: gate.promise,
      kind: "note",
      localId: "thumbnail-scope-runs-note",
    },
  );
  try {
    await store.attachFiles([
      file("a.png", "image/png", new Uint8Array([1])),
      file("b.png", "image/png", new Uint8Array([2])),
    ]);
    // Another scope begins while the first one's draws wait.
    scope = new AbortController();
    await store.attachFiles([
      file("c.png", "image/png", new Uint8Array([3])),
      file("d.png", "image/png", new Uint8Array([4])),
    ]);
    gate.resolve();
    await settledAttachmentThumbnails(thumbnails);

    expect(lines).toHaveLength(6);
    for (const summary of [lines[2], lines[5]])
      expect(summary).toMatch(/^Thumbnails: Uploads and downloads drew 2 of 2/);
  } finally {
    close();
  }
});
