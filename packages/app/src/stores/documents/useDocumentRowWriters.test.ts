import { afterEach, expect, spyOn, test } from "bun:test";
import type {
  DocumentSnapshot,
  DocumentStore,
  DocumentVerifiedAttributionSpan,
  EngineSliceView,
} from "@tearleads/client-sdk";
import { cleanup, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { versionOf } from "../../../test/helpers/attributionReads";
import {
  provenWriter,
  UNKNOWN_WRITER,
  UNPROVEN_WRITER,
} from "../../../test/helpers/rowWriters";
import {
  DocumentContext,
  DocumentEngineSliceContext,
} from "./DocumentsProvider";
import { serverCopyOf } from "./serverCopy";
import {
  createRowWriterResolver,
  createUnsentRowWriterResolver,
  type DocumentPeerWriters,
  useDocumentAttributionSpans,
  useDocumentRowWriters,
  useRowWritersForDocument,
} from "./useDocumentRowWriters";
import * as SessionSlice from "./useDocumentSessionEngineSlice";

const restorers: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) restore();
});

const ALICE_WRITERS: DocumentPeerWriters = {
  "7": {
    writerKeyFingerprint: "fp-alice",
    writerUserId: "user-alice",
  },
};

const ALICE_SPAN: DocumentVerifiedAttributionSpan = {
  authorityKind: "direct",
  endCounter: 5,
  peerId: "7",
  receiveOrder: 1,
  serverCreatedAt: "2026-04-10T10:00:01Z",
  signedAt: "2026-04-10T10:00:00Z",
  startCounter: 0,
  transparencyLeafIndex: null,
  transparencyLogId: null,
  transparencyTreeSize: null,
  updateId: "upd-1",
  writerDeviceId: "dev-alice",
  writerKeyFingerprint: "fp-alice",
  writerUserId: "user-alice",
};

function readySessionSlice(
  peerWriters: DocumentPeerWriters,
  attributionSpans: ReadonlyArray<DocumentVerifiedAttributionSpan> = [
    ALICE_SPAN,
  ],
): EngineSliceView<"document-session"> {
  return {
    error: null,
    revision: 1,
    slice: "document-session",
    state: {
      attributionSpans,
      containerIds: [],
      document: null,
      localId: "doc-local-1",
      peerWriters,
    },
    status: "ready",
  };
}

const LOADING_SLICE: EngineSliceView<"document-session"> = {
  error: null,
  revision: null,
  slice: "document-session",
  state: null,
  status: "loading",
};

test("resolves a peer to its Rust-verified writer regardless of claimed row name", () => {
  for (const isComplete of [true, false]) {
    const resolve = createRowWriterResolver(ALICE_WRITERS, isComplete);
    expect(resolve("7")).toEqual(provenWriter("user-alice"));
    expect(resolve("7", "user-bob")).toEqual(provenWriter("user-alice"));
  }
});

test.each([
  { peer: "9", writers: ALICE_WRITERS, why: "a peer without a signature" },
  { peer: null, writers: ALICE_WRITERS, why: "a row without a peer" },
  {
    peer: "7",
    writers: {},
    why: "a document without unambiguous peer writers",
  },
])(
  "$why is unproven only when the local copy is synced",
  ({ peer, writers }) => {
    const synced = createRowWriterResolver(writers, true);
    expect(synced(peer)).toEqual(UNPROVEN_WRITER);
    expect(synced(peer, "user-alice")).toEqual(UNPROVEN_WRITER);

    const syncing = createRowWriterResolver(writers, false);
    expect(syncing(peer, "user-alice")).toEqual(UNKNOWN_WRITER);

    const loading = createRowWriterResolver(null, true);
    expect(loading(peer, "user-alice")).toEqual(UNKNOWN_WRITER);
  },
);

test("an unsent document prefers Rust local_uncommitted peer attribution and falls back to the reader", () => {
  const withRustPeer = createUnsentRowWriterResolver("user-alice", {
    "7": { writerKeyFingerprint: "fp-alice", writerUserId: "user-alice" },
  });
  expect(withRustPeer("7", "user-bob")).toEqual(provenWriter("user-alice"));
  expect(withRustPeer("9", "user-alice")).toEqual(provenWriter("user-alice"));
  expect(withRustPeer("9", "user-bob")).toEqual(UNKNOWN_WRITER);

  const signedOut = createUnsentRowWriterResolver(null);
  expect(signedOut("7", "user-alice")).toEqual(UNKNOWN_WRITER);
  expect(signedOut("7", "")).toEqual(UNKNOWN_WRITER);
});

test("useDocumentRowWriters and useDocumentAttributionSpans read directly from the Rust document-session slice", () => {
  const snapshot: Partial<DocumentSnapshot> = {
    currentAuthorId: "user-alice",
    documentId: "srv-doc-1",
    hasPendingLocalWrites: false,
    ready: true,
    syncing: false,
    versionVector: versionOf(["7", 5]),
  };
  const store = {
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
  } as unknown as DocumentStore;

  const wrapper =
    (slice: EngineSliceView<"document-session">) =>
    ({ children }: { children: ReactNode }) =>
      createElement(
        DocumentContext.Provider,
        { value: store },
        createElement(
          DocumentEngineSliceContext.Provider,
          { value: slice },
          children,
        ),
      );

  const loadingView = renderHook(
    () => ({
      resolve: useDocumentRowWriters(true),
      spans: useDocumentAttributionSpans(true),
    }),
    { wrapper: wrapper(LOADING_SLICE) },
  );
  expect(loadingView.result.current.resolve("7")).toEqual(UNKNOWN_WRITER);
  expect(loadingView.result.current.spans).toBeNull();
  loadingView.unmount();

  const readyView = renderHook(
    () => ({
      resolve: useDocumentRowWriters(true),
      spans: useDocumentAttributionSpans(true),
    }),
    { wrapper: wrapper(readySessionSlice(ALICE_WRITERS)) },
  );
  expect(readyView.result.current.resolve("7")).toEqual(
    provenWriter("user-alice"),
  );
  expect(readyView.result.current.resolve("9")).toEqual(UNPROVEN_WRITER);
  expect(readyView.result.current.spans).toEqual([ALICE_SPAN]);
});

test("useRowWritersForDocument subscribes to the Rust slice for Contacts without DocumentProvider", () => {
  const requestedIds: Array<string | null | undefined> = [];
  const spy = spyOn(
    SessionSlice,
    "useDocumentSessionEngineSlice",
  ).mockImplementation((localId) => {
    requestedIds.push(localId);
    return localId ? readySessionSlice(ALICE_WRITERS) : null;
  });
  restorers.push(() => spy.mockRestore());

  const serverCopy = serverCopyOf({
    documentId: "srv-doc-1",
    hasPendingLocalWrites: false,
    ready: true,
    syncing: false,
    versionVector: versionOf(["7", 5]),
  });

  const disabled = renderHook(() =>
    useRowWritersForDocument({
      currentAuthorId: "user-alice",
      enabled: false,
      localId: "contact-1",
      serverCopy,
    }),
  );
  expect(disabled.result.current("7")).toEqual(UNKNOWN_WRITER);
  expect(requestedIds.at(-1)).toBeNull();
  disabled.unmount();

  const enabled = renderHook(() =>
    useRowWritersForDocument({
      currentAuthorId: "user-alice",
      enabled: true,
      localId: "contact-1",
      serverCopy,
    }),
  );
  expect(requestedIds.at(-1)).toBe("contact-1");
  expect(enabled.result.current("7")).toEqual(provenWriter("user-alice"));
  expect(enabled.result.current("9")).toEqual(UNPROVEN_WRITER);
});
