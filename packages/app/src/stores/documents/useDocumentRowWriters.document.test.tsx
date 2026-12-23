import { afterEach, expect, mock, test } from "bun:test";
import type { DocumentSnapshot, DocumentStore } from "@tearleads/client-sdk";
import { cleanup, renderHook } from "@testing-library/react";
import { useLayoutEffect } from "react";
import {
  attributionResponse,
  holdAttributionReads,
  rowsWrittenBy,
} from "../../../test/helpers/attributionReads";
import { provenWriter, UNKNOWN_WRITER } from "../../../test/helpers/rowWriters";
import { historicalDocumentSnapshot } from "../document-history/historicalDocumentStore";
import { DocumentContext, useDocument } from "./DocumentsProvider";
import * as RowWriters from "./useDocumentRowWriters";

afterEach(() => {
  cleanup();
  mock.restore();
});

const UNSENT: DocumentSnapshot = {
  attachments: [],
  attachmentStatusBySlotId: {},
  attachmentStorageKeyBySlotId: {},
  canAttach: true,
  canWrite: true,
  currentAuthorId: "reader-1",
  documentId: null,
  documentKind: "weight",
  effectiveAccessLevel: "admin",
  fieldValidationIssues: [],
  hasPendingLocalWrites: true,
  icon: null,
  ready: true,
  rows: [],
  structuredFields: {},
  syncing: false,
  text: "",
  title: "",
};

function mountInDocument<Result>(
  initial: Partial<DocumentSnapshot>,
  read: () => Result,
) {
  let snapshot: Partial<DocumentSnapshot> = { rows: [], ...initial };
  const store = {
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
  } as unknown as DocumentStore;
  const { rerender, result } = renderHook(read, {
    wrapper: ({ children }) => (
      <DocumentContext.Provider value={store}>
        {children}
      </DocumentContext.Provider>
    ),
  });
  function publish(patch: Partial<DocumentSnapshot>) {
    snapshot = { ...snapshot, ...patch };
    rerender();
  }
  return { publish, result };
}

test("the legacy wrapper reads its document from DocumentContext", async () => {
  const fixture = holdAttributionReads();
  const view = mountInDocument(
    { documentId: "context-document", syncing: false },
    () => RowWriters.useDocumentRowWriters(true),
  );
  expect(fixture.requests.map(({ documentId }) => documentId)).toEqual([
    "context-document",
  ]);
  await fixture.complete(
    0,
    attributionResponse("context-document", "context-writer"),
  );
  expect(view.result.current("7")).toEqual(provenWriter("context-writer"));
});

test.each([
  { documentId: null, ready: false, writer: UNKNOWN_WRITER },
  { documentId: null, ready: true, writer: provenWriter("reader-1") },
  { documentId: "doc-1", ready: true, writer: UNKNOWN_WRITER },
])(
  "only an opened document says that it is unsent: %o",
  ({ writer, ...state }) => {
    holdAttributionReads();
    const { result } = mountInDocument({ ...UNSENT, ...state }, () =>
      RowWriters.useDocumentRowWriters(true),
    );
    expect(result.current("7", "reader-1")).toEqual(writer);
  },
);

test.each([
  { live: { ready: false }, writer: UNKNOWN_WRITER },
  { live: { ready: true }, writer: provenWriter("reader-1") },
])(
  "a past version says that it is unsent only if the live one does: %o",
  ({ live, writer }) => {
    holdAttributionReads();
    const past = historicalDocumentSnapshot(
      { ...UNSENT, ...live },
      { ...UNSENT, documentKind: "weight" },
    );
    expect(past.ready).toBe(true);
    const { result } = mountInDocument(past, () =>
      RowWriters.useDocumentRowWriters(true),
    );
    expect(result.current("7", "reader-1")).toEqual(writer);
  },
);

/** A complete response in which each peer has its own signed uploader. */
function signedBy(users: Readonly<Record<string, string>>) {
  return {
    ...attributionResponse("doc-1", ""),
    segments: Object.entries(users).flatMap(([peerId, userId]) =>
      attributionResponse("doc-1", userId).segments.map((segment) => ({
        ...segment,
        peerId,
      })),
    ),
  };
}

const SYNCED: Partial<DocumentSnapshot> = {
  currentAuthorId: "reader-1",
  documentId: "doc-1",
  hasPendingLocalWrites: false,
  ready: true,
  rows: rowsWrittenBy("7"),
  syncing: false,
};

/** What each commit says of the rows. What React throws away does not count. */
function mountRows(initial: Partial<DocumentSnapshot>) {
  const shown: string[][] = [];
  const { publish } = mountInDocument(initial, () => {
    const { rows } = useDocument();
    const resolve = RowWriters.useDocumentRowWriters(true);
    useLayoutEffect(() => {
      shown.push(
        rows.map((row) => resolve(row.updatedByPeer, "reader-1").status),
      );
    });
  });
  return { publish, shown };
}

test("no row is called unproven over ordinary edits and syncs", async () => {
  const fixture = holdAttributionReads();
  const { publish, shown } = mountRows(SYNCED);
  expect(shown.at(-1)).toEqual(["unknown"]);
  await fixture.complete(0, signedBy({ "7": "writer-1" }));
  expect(shown.at(-1)).toEqual(["proven"]);

  // The reader adds a row, and it is sent.
  publish({ hasPendingLocalWrites: true, rows: rowsWrittenBy("7", "9") });
  expect(shown.at(-1)).toEqual(["proven", "unknown"]);
  publish({ syncing: true });
  expect(shown.at(-1)).toEqual(["proven", "unknown"]);
  // The end of the sync is known before the document says that it was sent.
  publish({ syncing: false });
  publish({ hasPendingLocalWrites: false });
  expect(shown.at(-1)).toEqual(["unknown", "unknown"]);
  const users = { "7": "writer-1", "9": "reader-1" };
  await fixture.complete(1, signedBy(users));
  expect(shown.at(-1)).toEqual(["proven", "proven"]);

  // A row of another writer arrives while this document has nothing to send.
  publish({ syncing: true });
  publish({ rows: rowsWrittenBy("7", "9", "11") });
  expect(shown.at(-1)).toEqual(["proven", "proven", "unknown"]);
  publish({ syncing: false });
  expect(shown.at(-1)).toEqual(["unknown", "unknown", "unknown"]);
  await fixture.complete(2, signedBy({ ...users, "11": "writer-2" }));
  expect(shown.at(-1)).toEqual(["proven", "proven", "proven"]);
  expect(shown.flat()).not.toContain("unproven");
  // One read when the document opens, and one for each sync.
  expect(fixture.requests).toHaveLength(3);

  // Only when the server has no signature for a row of a synced document.
  publish({ syncing: true });
  publish({ syncing: false });
  await fixture.complete(3, signedBy(users));
  expect(shown.at(-1)).toEqual(["proven", "proven", "unproven"]);
  expect(fixture.requests).toHaveLength(4);
  // The finding rests while the document has something to send again.
  publish({ hasPendingLocalWrites: true });
  expect(shown.at(-1)).toEqual(["proven", "proven", "unknown"]);
});

test.each([
  {
    before: { hasPendingLocalWrites: true, rows: rowsWrittenBy("7", "9") },
    why: "that waited to be sent when they were read",
  },
  { before: {}, why: "that came after they were read" },
])(
  "signatures are read once more for a row $why, though no sync was seen",
  async ({ before }) => {
    const fixture = holdAttributionReads();
    const { publish, shown } = mountRows({ ...SYNCED, ...before });
    await fixture.complete(0, signedBy({ "7": "writer-1" }));
    publish({ ...SYNCED, rows: rowsWrittenBy("7", "9") });
    expect(fixture.requests).toHaveLength(2);
    expect(shown.at(-1)).toEqual(["unknown", "unknown"]);
    expect(shown.flat()).not.toContain("unproven");

    // The second answer decides, also if it has nothing for the row.
    await fixture.complete(1, signedBy({ "7": "writer-1" }));
    expect(shown.at(-1)).toEqual(["proven", "unproven"]);
    expect(fixture.requests).toHaveLength(2);
  },
);

test.each([
  { createdByPeer: "9" },
  { updatedByPeer: "9" },
  { fieldEditors: { weight: "9" } },
])("signatures are read once more for a peer in %o", async (part) => {
  const fixture = holdAttributionReads();
  const { publish } = mountRows(SYNCED);
  await fixture.complete(0, signedBy({ "7": "writer-1" }));
  publish({ rows: rowsWrittenBy("7").map((row) => ({ ...row, ...part })) });
  expect(fixture.requests).toHaveLength(2);
  await fixture.complete(1, signedBy({ "7": "writer-1" }));
  expect(fixture.requests).toHaveLength(2);
});

test("a second read that fails names nobody and is not repeated", async () => {
  const fixture = holdAttributionReads();
  const { publish, shown } = mountRows(SYNCED);
  await fixture.complete(0, signedBy({ "7": "writer-1" }));
  publish({ rows: rowsWrittenBy("7", "9") });
  await fixture.fail(1);
  publish({});
  expect(shown.at(-1)).toEqual(["unknown", "unknown"]);
  expect(fixture.requests).toHaveLength(2);
});

test("useDocumentAttributionSegments holds exact-op segments across same-scope sync refreshes and clears fail-closed", async () => {
  const fixture = holdAttributionReads();
  const view = mountInDocument({ documentId: "doc-1", syncing: false }, () =>
    RowWriters.useDocumentAttributionSegments(true),
  );

  await fixture.complete(0, attributionResponse("doc-1", "writer-1"));
  expect(view.result.current.map((s) => s.writerUserId)).toEqual(["writer-1"]);

  // Trigger a same-scope post-sync refresh: segments stay visible while loading.
  view.publish({ syncing: true });
  view.publish({ syncing: false });
  expect(fixture.requests).toHaveLength(2);
  expect(view.result.current.map((s) => s.writerUserId)).toEqual(["writer-1"]);

  // A rejected refresh discards prior segments fail-closed and a later refresh
  // must not resurrect them while loading.
  await fixture.fail(1);
  expect(view.result.current).toEqual([]);
  view.publish({ syncing: true });
  view.publish({ syncing: false });
  expect(fixture.requests).toHaveLength(3);
  expect(view.result.current).toEqual([]);

  // Switching documents clears held segments immediately on first render.
  await fixture.complete(2, attributionResponse("doc-1", "writer-2"));
  expect(view.result.current.map((s) => s.writerUserId)).toEqual(["writer-2"]);
  view.publish({ documentId: "doc-2" });
  expect(view.result.current).toEqual([]);
});
