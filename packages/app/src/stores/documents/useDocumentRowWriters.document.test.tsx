import { afterEach, expect, mock, test } from "bun:test";
import type { DocumentSnapshot, DocumentStore } from "@tearleads/client-sdk";
import { cleanup, renderHook } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { provenWriter, UNKNOWN_WRITER } from "../../../test/helpers/rowWriters";
import {
  attributionResponse,
  holdAttributionReads,
} from "./attribution.testUtils";
import { DocumentContext } from "./DocumentsProvider";
import * as RowWriters from "./useDocumentRowWriters";

afterEach(() => {
  cleanup();
  mock.restore();
});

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
    const { result } = mountInDocument(
      { currentAuthorId: "reader-1", syncing: false, ...state },
      () => RowWriters.useDocumentRowWriters(true),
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

test("no row is called unproven over ordinary edits and syncs", async () => {
  const fixture = holdAttributionReads();
  // The peers that wrote the rows of the document, and how each commit shows
  // them. What React renders and throws away does not count.
  const peers = ["7"];
  const shown: string[][] = [];
  const { publish } = mountInDocument(
    {
      currentAuthorId: "reader-1",
      documentId: "doc-1",
      hasPendingLocalWrites: false,
      ready: true,
      syncing: false,
    },
    () => {
      const resolve = RowWriters.useDocumentRowWriters(true);
      useLayoutEffect(() => {
        shown.push(peers.map((peer) => resolve(peer, "reader-1").status));
      });
    },
  );
  expect(shown.at(-1)).toEqual(["unknown"]);
  await fixture.complete(0, signedBy({ "7": "writer-1" }));
  expect(shown.at(-1)).toEqual(["proven"]);

  // The reader adds a row, and it is sent.
  peers.push("9");
  publish({ hasPendingLocalWrites: true });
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
  peers.push("11");
  publish({});
  expect(shown.at(-1)).toEqual(["proven", "proven", "unknown"]);
  publish({ syncing: false });
  expect(shown.at(-1)).toEqual(["unknown", "unknown", "unknown"]);
  await fixture.complete(2, signedBy({ ...users, "11": "writer-2" }));
  expect(shown.at(-1)).toEqual(["proven", "proven", "proven"]);
  expect(shown.flat()).not.toContain("unproven");

  // Only when the server has no signature for a row of a synced document.
  publish({ syncing: true });
  publish({ syncing: false });
  await fixture.complete(3, signedBy(users));
  expect(shown.at(-1)).toEqual(["proven", "proven", "unproven"]);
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
