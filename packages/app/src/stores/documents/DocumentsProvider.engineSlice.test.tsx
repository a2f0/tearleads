import { afterEach, expect, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useContext } from "react";
import {
  closeMemoryEngineHost,
  createSliceHostConfig,
  createSliceSnapshotTransport,
  EngineSliceProviders,
  openMemoryEngineHost,
} from "../../../test/helpers/engine/engineSliceTestHarness";
import {
  type EngineHostContextValue,
  useOptionalEngineHost,
} from "../../providers/engine/EngineProvider";
import { DocumentHistoryViewContext } from "../document-history/historicalDocumentView";
import {
  type AppDocumentContextValue,
  DocumentIsHistoricalContext,
  DocumentsProvider,
  useDocument,
} from "./DocumentsProvider";

afterEach(cleanup);

test("DocumentsProvider consumes live Rust document-session slice with push invalidations, isolates past versions, and falls back when closed", async () => {
  let revision = 1;
  let text = "Rust Live Title\nBody v1";
  let versionVector = "vv-1";
  const requestedLocalIds: Array<string | undefined> = [];
  const { invalidate, transport } = createSliceSnapshotTransport(
    "document-session",
    (params) => {
      requestedLocalIds.push(params?.localId);
      return {
        revision,
        slice: "document-session",
        state: {
          attributionSpans: [],
          containerIds: ["folder-1"],
          document: {
            attachments: [],
            documentKind: "note",
            fields: {},
            localId: params?.localId ?? "doc-live",
            rows: [],
            text,
            versionVector,
          },
          localId: params?.localId ?? "doc-live",
          peerWriters: {},
        },
      };
    },
  );

  const captured: {
    doc: AppDocumentContextValue | null;
    host: EngineHostContextValue | null;
    isHistorical: boolean | null;
  } = {
    doc: null,
    host: null,
    isHistorical: null,
  };

  function Probe() {
    captured.host = useOptionalEngineHost();
    captured.doc = useDocument();
    captured.isHistorical = useContext(DocumentIsHistoricalContext);
    return null;
  }

  const hostConfig = createSliceHostConfig(transport);
  const liveTree = (
    <EngineSliceProviders hostConfig={hostConfig}>
      <DocumentsProvider initialText="Legacy text" localId="doc-live">
        <Probe />
      </DocumentsProvider>
    </EngineSliceProviders>
  );

  const view = render(liveTree);

  expect(captured.doc?.engineSlice).toBeNull();
  expect(captured.doc?.ready).toBe(false);
  expect(captured.doc?.text).toBe("");

  await openMemoryEngineHost(captured.host, "document-session-slice-test");

  await waitFor(() => {
    expect(captured.doc?.engineSlice?.status).toBe("ready");
    expect(captured.doc?.text).toBe("Rust Live Title\nBody v1");
    expect(captured.doc?.title).toBe("Rust Live Title");
    expect(captured.doc?.versionVector).toBe("vv-1");
  });
  expect(requestedLocalIds.at(-1)).toBe("doc-live");
  expect(captured.doc?.canWrite).toBe(false);
  expect(captured.doc?.canAttach).toBe(false);

  // Push invalidation refreshes live document-session text and version vector.
  revision = 2;
  text = "Rust Updated Title\nBody v2";
  versionVector = "vv-2";
  act(() => {
    invalidate();
  });

  await waitFor(() => {
    expect(captured.doc?.engineSlice?.revision).toBe(2);
    expect(captured.doc?.text).toBe("Rust Updated Title\nBody v2");
    expect(captured.doc?.title).toBe("Rust Updated Title");
    expect(captured.doc?.versionVector).toBe("vv-2");
  });

  // Historical past version view must never be overlaid by live engineSlice.
  const pastCaptured: {
    doc: AppDocumentContextValue | null;
    isHistorical: boolean | null;
  } = { doc: null, isHistorical: null };
  function PastProbe() {
    pastCaptured.doc = useDocument();
    pastCaptured.isHistorical = useContext(DocumentIsHistoricalContext);
    return null;
  }

  view.rerender(
    <EngineSliceProviders hostConfig={hostConfig}>
      <DocumentHistoryViewContext.Provider
        value={{
          attachments: [],
          documentKind: "note",
          fieldValidationIssues: [],
          rows: [],
          structuredFields: {},
          text: "Historical Stop",
          title: "Historical Stop",
        }}
      >
        <DocumentsProvider initialText="Legacy text" localId="doc-live">
          <PastProbe />
        </DocumentsProvider>
      </DocumentHistoryViewContext.Provider>
    </EngineSliceProviders>,
  );

  expect(captured.isHistorical).toBe(false);
  expect(pastCaptured.doc?.engineSlice).toBeNull();
  expect(pastCaptured.doc?.text).toBe("Historical Stop");
  expect(pastCaptured.doc?.canWrite).toBe(false);
  expect(pastCaptured.isHistorical).toBe(true);

  // Removing history view and closing the engine restores legacy fallback cleanly.
  view.rerender(liveTree);
  await closeMemoryEngineHost(captured.host);
  expect(captured.doc?.engineSlice).toBeNull();
  expect(captured.doc?.ready).toBe(false);
  expect(captured.doc?.text).toBe("");

  view.unmount();
});
