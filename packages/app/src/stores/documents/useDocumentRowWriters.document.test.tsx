import { afterEach, expect, mock, test } from "bun:test";
import type { DocumentSnapshot, DocumentStore } from "@tearleads/client-sdk";
import { cleanup, renderHook } from "@testing-library/react";
import { useLayoutEffect } from "react";
import {
  attributionResponse,
  holdAttributionReads,
  rowsWrittenBy,
  versionOf,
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
  versionVector: versionOf(["7", 5]),
};

function mountInDocument<Result>(
  initial: Partial<DocumentSnapshot>,
  read: () => Result,
) {
  let snapshot = initial;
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

test("a document that was reset takes the reader's name from a row until it is sent", async () => {
  const fixture = holdAttributionReads();
  const { publish, result } = mountInDocument(SYNCED, () =>
    RowWriters.useDocumentRowWriters(true),
  );
  // Another writer put the reader's name into the row.
  const shown = () => result.current("7", "reader-1");
  await fixture.complete(0, attributionResponse("doc-1", "writer-1"));
  expect(shown()).toEqual(provenWriter("writer-1"));

  // The reset clears the id and queues the whole history again.
  publish({ documentId: null, hasPendingLocalWrites: true });
  expect(shown()).toEqual(provenWriter("reader-1"));

  // The reader's account signs all of it when it is sent.
  publish({ documentId: "doc-2", hasPendingLocalWrites: false });
  expect(shown()).toEqual(UNKNOWN_WRITER);
  await fixture.complete(1, attributionResponse("doc-2", "reader-1"));
  expect(shown()).toEqual(provenWriter("reader-1"));
});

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
  versionVector: versionOf(["7", 5]),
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
  publish({
    hasPendingLocalWrites: true,
    rows: rowsWrittenBy("7", "9"),
    versionVector: versionOf(["7", 5], ["9", 5]),
  });
  expect(shown.at(-1)).toEqual(["proven", "unknown"]);
  publish({ syncing: true });
  expect(shown.at(-1)).toEqual(["proven", "unknown"]);
  // The end of the sync is known before the document says that it was sent.
  publish({ syncing: false });
  expect(shown.at(-1)).toEqual(["proven", "unknown"]);
  expect(fixture.requests).toHaveLength(1);
  publish({ hasPendingLocalWrites: false });
  expect(shown.at(-1)).toEqual(["unknown", "unknown"]);
  const users = { "7": "writer-1", "9": "reader-1" };
  await fixture.complete(1, signedBy(users));
  expect(shown.at(-1)).toEqual(["proven", "proven"]);

  // A sync that brings nothing leaves every name where it is.
  shown.length = 0;
  publish({ syncing: true });
  publish({ syncing: false });
  expect(shown.flat().every((status) => status === "proven")).toBe(true);
  expect(fixture.requests).toHaveLength(2);

  // A row of another writer arrives while this document has nothing to send.
  publish({ syncing: true });
  const last = versionOf(["7", 5], ["9", 5], ["11", 5]);
  publish({ rows: rowsWrittenBy("7", "9", "11"), versionVector: last });
  expect(shown.at(-1)).toEqual(["proven", "proven", "unknown"]);
  publish({ syncing: false });
  expect(shown.at(-1)).toEqual(["unknown", "unknown", "unknown"]);
  expect(shown.flat()).not.toContain("unproven");

  // Only when the server has no signature for a row of a synced document.
  await fixture.complete(2, signedBy(users));
  expect(shown.at(-1)).toEqual(["proven", "proven", "unproven"]);
  // The finding rests while the document has something to send again.
  publish({ hasPendingLocalWrites: true });
  expect(shown.at(-1)).toEqual(["proven", "proven", "unknown"]);
  // One read when the document opens, and one for each new version.
  expect(fixture.requests).toHaveLength(3);
});

test.each([{ hasPendingLocalWrites: true }, { syncing: true }])(
  "a read while changes are on their way proves names, and finds none missing: %o",
  async (underWay) => {
    const fixture = holdAttributionReads();
    const rows = rowsWrittenBy("7", "9");
    const versionVector = versionOf(["7", 5], ["9", 5]);
    const { publish, shown } = mountRows({
      ...SYNCED,
      rows,
      versionVector,
      ...underWay,
    });
    await fixture.complete(0, signedBy({ "7": "writer-1" }));
    expect(shown.at(-1)).toEqual(["proven", "unknown"]);
    // The document stays at its version when its last change is sent.
    publish({ ...SYNCED, rows, versionVector });
    expect(fixture.requests).toHaveLength(2);
    expect(shown.at(-1)).toEqual(["unknown", "unknown"]);
    expect(shown.flat()).not.toContain("unproven");

    // The second answer decides, also if it has nothing for the row.
    await fixture.complete(1, signedBy({ "7": "writer-1" }));
    expect(shown.at(-1)).toEqual(["proven", "unproven"]);
    expect(fixture.requests).toHaveLength(2);
  },
);

test("signatures are read for a row that comes although no sync was seen", async () => {
  const fixture = holdAttributionReads();
  const { publish, shown } = mountRows(SYNCED);
  await fixture.complete(0, signedBy({ "7": "writer-1" }));
  // The same peer, so only the version tells that something is new.
  publish({ versionVector: versionOf(["7", 9]) });
  expect(fixture.requests).toHaveLength(2);
  expect(shown.at(-1)).toEqual(["unknown"]);
  const second = signedBy({ "7": "writer-2" }).segments;
  const two = signedBy({ "7": "writer-1" });
  two.segments.push(
    ...second.map((segment) => ({
      ...segment,
      endCounter: 9,
      startCounter: 5,
    })),
  );
  await fixture.complete(1, two);
  expect(shown.at(-1)).toEqual(["unproven"]);
});

test("an update that this device finds void leaves the writers as they are", async () => {
  const fixture = holdAttributionReads();
  const { publish, shown } = mountRows(SYNCED);
  // The same peer with another key, which the server got before the read and
  // this device pulls only after it.
  const [ahead] = signedBy({ "7": "writer-2" }).segments;
  const answer = signedBy({ "7": "writer-1" });
  if (ahead) answer.segments.push({ ...ahead, endCounter: 9, startCounter: 5 });
  await fixture.complete(0, answer);
  expect(shown.at(-1)).toEqual(["proven"]);

  shown.length = 0;
  publish({ syncing: true });
  publish({ syncing: false });
  expect(shown.flat().every((status) => status === "proven")).toBe(true);
  expect(shown.length).toBeGreaterThan(0);
  expect(fixture.requests).toHaveLength(1);
});

test("one read names the writers of every past version", async () => {
  const fixture = holdAttributionReads();
  const versionVector = versionOf(["7", 5], ["9", 5]);
  const live = { ...UNSENT, ...SYNCED, versionVector };
  const pastWith = (...peers: string[]) =>
    historicalDocumentSnapshot(live, {
      ...live,
      documentKind: "weight",
      rows: rowsWrittenBy(...peers),
    });
  const { publish, shown } = mountRows(pastWith("7"));
  await fixture.complete(0, signedBy({ "7": "writer-1" }));
  expect(shown.at(-1)).toEqual(["proven"]);
  publish(pastWith());
  publish(pastWith("7", "9"));
  expect(shown.at(-1)).toEqual(["proven", "unproven"]);
  // Another tab has just stored a row that the live document does not know.
  publish(pastWith("7", "11"));
  expect(shown.at(-1)).toEqual(["proven", "unknown"]);
  expect(fixture.requests).toHaveLength(1);
});

test("the history holds its segments while those of a new version are read, and clears them fail-closed", async () => {
  const fixture = holdAttributionReads();
  const view = mountInDocument(SYNCED, () =>
    RowWriters.useDocumentAttributionSegments(true),
  );
  const writers = () => view.result.current.map((held) => held.writerUserId);

  await fixture.complete(0, attributionResponse("doc-1", "writer-1"));
  expect(writers()).toEqual(["writer-1"]);

  // Segments stay visible while the same document loads those of a new version.
  view.publish({ versionVector: versionOf(["7", 6]) });
  expect(fixture.requests).toHaveLength(2);
  expect(writers()).toEqual(["writer-1"]);

  // A rejected refresh discards prior segments fail-closed and a later refresh
  // must not resurrect them while loading.
  await fixture.fail(1);
  expect(writers()).toEqual([]);
  view.publish({ syncing: true });
  expect(fixture.requests).toHaveLength(3);
  expect(writers()).toEqual([]);
  view.publish({ syncing: false });
  expect(fixture.requests).toHaveLength(4);
  expect(writers()).toEqual([]);

  // Switching documents clears held segments immediately on first render.
  await fixture.complete(3, attributionResponse("doc-1", "writer-2"));
  expect(writers()).toEqual(["writer-2"]);
  view.publish({ documentId: "doc-2" });
  expect(writers()).toEqual([]);
});
