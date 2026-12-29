import { afterEach, expect, test } from "bun:test";
import {
  createEngineClient,
  type EngineSliceSnapshot,
  type EngineTransport,
  type EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useContext } from "react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "../../providers/engine/EngineProvider";
import { AppCapabilitiesProvider } from "../../providers/host/AppCapabilitiesProvider";
import { AppHostConfigProvider } from "../../providers/host/AppHostConfigProvider";
import { LocalKeyringLockProvider } from "../../providers/local-keyring/LocalKeyringLockProvider";
import { LogProvider } from "../../providers/logging/LogProvider";
import { TearleadsProvider } from "../../providers/sdk/TearleadsProvider";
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
  let pushHandlers: EngineTransportPushHandlers | null = null;
  const requestedLocalIds: Array<string | undefined> = [];

  const transport: EngineTransport = {
    async close() {},
    async execute(command) {
      if (
        command.method === "getSliceSnapshot" &&
        command.slice === "document-session"
      ) {
        requestedLocalIds.push(command.params?.localId);
        const snapshot: EngineSliceSnapshot<"document-session"> = {
          revision,
          slice: "document-session",
          state: {
            attributionBaselinePeers: [],
            attributionSpans: [],
            containerIds: ["folder-1"],
            document: {
              attachments: [],
              documentKind: "note",
              fields: {},
              localId: command.params?.localId ?? "doc-live",
              rows: [],
              text,
              versionVector,
            },
            localId: command.params?.localId ?? "doc-live",
            peerWriters: {},
          },
        };
        return { kind: "sliceSnapshot", snapshot };
      }
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      pushHandlers = handlers;
      return () => {
        pushHandlers = null;
      };
    },
  };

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

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => createEngineClient(transport),
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <AppCapabilitiesProvider>
        <LocalKeyringLockProvider>
          <LogProvider>
            <TearleadsProvider>
              <EngineProvider>
                <DocumentsProvider initialText="Legacy text" localId="doc-live">
                  <Probe />
                </DocumentsProvider>
              </EngineProvider>
            </TearleadsProvider>
          </LogProvider>
        </LocalKeyringLockProvider>
      </AppCapabilitiesProvider>
    </AppHostConfigProvider>,
  );

  expect(captured.doc?.engineSlice).toBeNull();
  expect(captured.doc?.ready).toBe(false);
  expect(captured.doc?.text).toBe("");

  await act(async () => {
    await captured.host?.open({
      dbName: "document-session-slice-test",
      key: "k",
      persistence: "memory",
      scopeKey: "alice",
    });
  });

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
    pushHandlers?.onInvalidateSlices?.(["document-session"]);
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
    <AppHostConfigProvider value={hostConfig}>
      <AppCapabilitiesProvider>
        <LocalKeyringLockProvider>
          <LogProvider>
            <TearleadsProvider>
              <EngineProvider>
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
                  <DocumentsProvider
                    initialText="Legacy text"
                    localId="doc-live"
                  >
                    <PastProbe />
                  </DocumentsProvider>
                </DocumentHistoryViewContext.Provider>
              </EngineProvider>
            </TearleadsProvider>
          </LogProvider>
        </LocalKeyringLockProvider>
      </AppCapabilitiesProvider>
    </AppHostConfigProvider>,
  );

  expect(captured.isHistorical).toBe(false);
  expect(pastCaptured.doc?.engineSlice).toBeNull();
  expect(pastCaptured.doc?.text).toBe("Historical Stop");
  expect(pastCaptured.doc?.canWrite).toBe(false);
  expect(pastCaptured.isHistorical).toBe(true);

  // Removing history view and closing the engine restores legacy fallback cleanly.
  view.rerender(
    <AppHostConfigProvider value={hostConfig}>
      <AppCapabilitiesProvider>
        <LocalKeyringLockProvider>
          <LogProvider>
            <TearleadsProvider>
              <EngineProvider>
                <DocumentsProvider initialText="Legacy text" localId="doc-live">
                  <Probe />
                </DocumentsProvider>
              </EngineProvider>
            </TearleadsProvider>
          </LogProvider>
        </LocalKeyringLockProvider>
      </AppCapabilitiesProvider>
    </AppHostConfigProvider>,
  );
  await act(async () => {
    await captured.host?.close();
  });
  expect(captured.doc?.engineSlice).toBeNull();
  expect(captured.doc?.ready).toBe(false);
  expect(captured.doc?.text).toBe("");

  view.unmount();
});
