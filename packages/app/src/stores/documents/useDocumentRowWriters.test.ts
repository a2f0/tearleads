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
import { inEveryOrder } from "../../../test/helpers/everyOrder";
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
  options: {
    readonly attributionBaselinePeers?: ReadonlyArray<string>;
    readonly attributionSpans?: ReadonlyArray<DocumentVerifiedAttributionSpan>;
    readonly versionVector?: string;
  } = {},
): EngineSliceView<"document-session"> {
  return {
    error: null,
    revision: 1,
    slice: "document-session",
    state: {
      attributionBaselinePeers: options.attributionBaselinePeers ?? [],
      attributionSpans: options.attributionSpans ?? [ALICE_SPAN],
      containerIds: [],
      document: {
        attachments: [],
        documentKind: "contact",
        fields: {},
        localId: "doc-local-1",
        rows: [],
        text: "",
        versionVector: options.versionVector ?? versionOf(["7", 5]),
      },
      localId: "doc-local-1",
      peerWriters,
    },
    status: "ready",
  };
}

const ERROR_SLICE: EngineSliceView<"document-session"> = {
  error: "slice failed",
  revision: null,
  slice: "document-session",
  state: null,
  status: "error",
};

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

function syncedDocumentWrapper(
  slice: EngineSliceView<"document-session"> | null,
) {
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
  return ({ children }: { children: ReactNode }) =>
    createElement(
      DocumentContext.Provider,
      { value: store },
      createElement(
        DocumentEngineSliceContext.Provider,
        { value: slice },
        children,
      ),
    );
}

test("useDocumentRowWriters and useDocumentAttributionSpans read directly from the Rust document-session slice", () => {
  const loadingView = renderHook(
    () => ({
      resolve: useDocumentRowWriters(true),
      spans: useDocumentAttributionSpans(true),
    }),
    { wrapper: syncedDocumentWrapper(LOADING_SLICE) },
  );
  expect(loadingView.result.current.resolve("7")).toEqual(UNKNOWN_WRITER);
  expect(loadingView.result.current.spans).toBeNull();
  loadingView.unmount();

  const readyView = renderHook(
    () => ({
      resolve: useDocumentRowWriters(true),
      spans: useDocumentAttributionSpans(true),
    }),
    { wrapper: syncedDocumentWrapper(readySessionSlice(ALICE_WRITERS)) },
  );
  expect(readyView.result.current.resolve("7")).toEqual(
    provenWriter("user-alice"),
  );
  expect(readyView.result.current.resolve("9")).toEqual(UNPROVEN_WRITER);
  expect(readyView.result.current.spans).toEqual([ALICE_SPAN]);
});

test("useRowWritersForDocument subscribes to the Rust slice for Contacts without DocumentProvider", () => {
  const calls: Array<{
    readonly enabled: boolean | undefined;
    readonly localId: string | null | undefined;
  }> = [];
  const spy = spyOn(
    SessionSlice,
    "useDocumentSessionEngineSlice",
  ).mockImplementation((localId, options) => {
    calls.push({ enabled: options?.enabled, localId });
    return localId && options?.enabled !== false
      ? readySessionSlice(ALICE_WRITERS)
      : null;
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
  expect(calls.at(-1)).toEqual({ enabled: false, localId: null });
  disabled.unmount();

  const enabled = renderHook(() =>
    useRowWritersForDocument({
      currentAuthorId: "user-alice",
      enabled: true,
      localId: "contact-1",
      serverCopy,
    }),
  );
  expect(calls.at(-1)).toEqual({ enabled: true, localId: "contact-1" });
  expect(enabled.result.current("7")).toEqual(provenWriter("user-alice"));
  expect(enabled.result.current("9")).toEqual(UNPROVEN_WRITER);
});

test("pre-v36 attribution baseline peers resolve to unknown instead of unproven", () => {
  const baseline = new Set(["7"]);
  const synced = createRowWriterResolver({}, true, baseline);
  expect(synced("7")).toEqual(UNKNOWN_WRITER);
  expect(synced("9")).toEqual(UNPROVEN_WRITER);

  const serverCopy = serverCopyOf({
    documentId: "srv-doc-1",
    hasPendingLocalWrites: false,
    ready: true,
    syncing: false,
    versionVector: versionOf(["7", 5]),
  });
  const upgraded = renderHook(() =>
    useRowWritersForDocument({
      currentAuthorId: "user-alice",
      enabled: true,
      engineSlice: readySessionSlice({}, { attributionBaselinePeers: ["7"] }),
      localId: "contact-1",
      serverCopy,
    }),
  );
  expect(upgraded.result.current("7")).toEqual(UNKNOWN_WRITER);
  expect(upgraded.result.current("9")).toEqual(UNPROVEN_WRITER);
});

test("useDocumentAttributionSpans settles to empty on slice error or missing engine", () => {
  const fallbackSpy = spyOn(
    SessionSlice,
    "useDocumentSessionEngineSlice",
  ).mockReturnValue(null);
  restorers.push(() => fallbackSpy.mockRestore());

  const errored = renderHook(() => useDocumentAttributionSpans(true), {
    wrapper: syncedDocumentWrapper(ERROR_SLICE),
  });
  expect(errored.result.current).toEqual([]);
  errored.unmount();

  const missingEngine = renderHook(() => useDocumentAttributionSpans(true), {
    wrapper: syncedDocumentWrapper(null),
  });
  expect(missingEngine.result.current).toEqual([]);
});

test("every interleaving of store and slice updates avoids false unproven and stale reused writers", async () => {
  const v1 = versionOf(["7", 5]);
  const v2 = versionOf(["7", 8], ["9", 3]);
  const storeV1 = serverCopyOf({
    documentId: "srv-doc-1",
    hasPendingLocalWrites: false,
    ready: true,
    syncing: false,
    versionVector: v1,
  });
  const storeV2 = serverCopyOf({
    documentId: "srv-doc-1",
    hasPendingLocalWrites: false,
    ready: true,
    syncing: false,
    versionVector: v2,
  });
  const sliceV1 = readySessionSlice(ALICE_WRITERS, { versionVector: v1 });
  // At v2, peer 7 became ambiguous (reused) and peer 9 was signed by Bob.
  const sliceV2 = readySessionSlice(
    {
      "9": { writerKeyFingerprint: "fp-bob", writerUserId: "user-bob" },
    },
    { versionVector: v2 },
  );

  const runs = await inEveryOrder(async (choose) => {
    let serverCopy = storeV1;
    let engineSlice: EngineSliceView<"document-session"> = sliceV1;
    const view = renderHook(
      ({ copy, slice }) =>
        useRowWritersForDocument({
          currentAuthorId: "user-alice",
          enabled: true,
          engineSlice: slice,
          localId: "contact-1",
          serverCopy: copy,
        }),
      { initialProps: { copy: serverCopy, slice: engineSlice } },
    );

    const pending = [
      () => {
        serverCopy = storeV2;
      },
      () => {
        engineSlice = sliceV2;
      },
    ];
    while (pending.length > 0) {
      const next = pending.splice(choose(pending.length), 1)[0];
      next?.();
      view.rerender({ copy: serverCopy, slice: engineSlice });
      const atV2 = serverCopy === storeV2 && engineSlice === sliceV2;
      if (atV2) {
        expect(view.result.current("7")).toEqual(UNPROVEN_WRITER);
        expect(view.result.current("9")).toEqual(provenWriter("user-bob"));
      } else {
        // While versions diverge, neither the new peer 9 flashes unproven nor
        // does reused peer 7 keep its stale v1 Alice writer.
        expect(view.result.current("9")).toEqual(UNKNOWN_WRITER);
        expect(view.result.current("7")).toEqual(UNKNOWN_WRITER);
      }
    }
    view.unmount();
  });
  expect(runs).toBe(2);
});
