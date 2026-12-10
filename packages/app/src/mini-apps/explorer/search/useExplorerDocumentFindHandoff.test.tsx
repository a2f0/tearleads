import { afterEach, expect, test } from "bun:test";
import {
  MiniAppWindow,
  useWindowStateData,
  WindowStateProvider,
} from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useCallback, useState } from "react";
import { AppNavigationTestProvider } from "../../../../test/helpers/appNavigationTestProvider";
import {
  createMiniApps,
  EmptyMiniApp,
} from "../../../../test/helpers/miniAppBusFixtures";
import {
  MiniAppBusProvider,
  useMiniAppBusActions,
  useOptionalMiniAppMessage,
} from "../../shared/bus/bus";
import type { ExplorerMiniAppMessage } from "../messages";
import { useExplorerDocumentFindHandoff } from "./useExplorerDocumentFindHandoff";

afterEach(cleanup);

function WindowLayer() {
  const { windows } = useWindowStateData();
  return windows.map((windowEntry) => (
    <MiniAppWindow key={windowEntry.id} windowId={windowEntry.id} />
  ));
}

function isFocusMessage(message: ExplorerMiniAppMessage): boolean {
  return message.type === "focus-container-contents";
}

test("claims open-document-find without interfering with sibling focus-container-contents subscribers", async () => {
  const focusMessages: string[] = [];

  function ExplorerHarness() {
    const [selectedDocId, setSelectedDocId] = useState<string | null>("doc-a");
    const handleFocus = useCallback((message: ExplorerMiniAppMessage) => {
      if (message.type === "focus-container-contents") {
        focusMessages.push(message.containerId);
      }
    }, []);
    useOptionalMiniAppMessage("explorer", handleFocus, isFocusMessage);

    const { initialFindQuery, requestDocumentFind } =
      useExplorerDocumentFindHandoff(selectedDocId);

    return (
      <div>
        <span data-testid="handoff-state">
          {initialFindQuery?.request
            ? `${initialFindQuery.request.requestId}:${initialFindQuery.request.query}`
            : "none"}
        </span>
        <button onClick={() => setSelectedDocId(null)} type="button">
          Select folder
        </button>
        <button onClick={() => setSelectedDocId("doc-b")} type="button">
          Select doc-b
        </button>
        <button onClick={() => setSelectedDocId("doc-c")} type="button">
          Select doc-c
        </button>
        <button
          onClick={() => {
            if (initialFindQuery?.request) {
              initialFindQuery.consume(initialFindQuery.request.requestId);
            }
          }}
          type="button"
        >
          Consume handoff
        </button>
        <button
          onClick={() => requestDocumentFind("doc-c", ' "budget plan" ')}
          type="button"
        >
          Request folder search handoff
        </button>
      </div>
    );
  }

  function BusTriggers() {
    const { openMiniApp, sendMiniAppMessage } = useMiniAppBusActions();
    return (
      <div>
        <button
          onClick={() => {
            openMiniApp({
              appId: "explorer",
              message: {
                appId: "explorer",
                localId: "doc-b",
                query: "roadmap",
                type: "open-document-find",
              },
            });
            sendMiniAppMessage({
              appId: "explorer",
              containerId: "folder-1",
              type: "focus-container-contents",
            });
          }}
          type="button"
        >
          Send both messages
        </button>
      </div>
    );
  }

  const view = render(
    <WindowStateProvider>
      <AppNavigationTestProvider
        launcher={{
          apps: {
            ...createMiniApps(EmptyMiniApp),
            explorer: {
              createComponent: () => ExplorerHarness,
              title: "Explorer",
            },
          },
        }}
        mode="windowed"
      >
        <MiniAppBusProvider>
          <BusTriggers />
          <WindowLayer />
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );

  fireEvent.click(view.getByRole("button", { name: "Send both messages" }));

  // Both subscribers claim their own message; while doc-a is still selected,
  // the doc-b handoff is held without leaking to doc-a.
  await waitFor(() => {
    expect(focusMessages).toEqual(["folder-1"]);
  });
  expect(view.getByTestId("handoff-state").textContent).toBe("none");

  // Switching to doc-b delivers the pending handoff.
  fireEvent.click(view.getByRole("button", { name: "Select doc-b" }));
  expect(view.getByTestId("handoff-state").textContent).toBe("1:roadmap");

  // Consuming clears the handoff.
  fireEvent.click(view.getByRole("button", { name: "Consume handoff" }));
  expect(view.getByTestId("handoff-state").textContent).toBe("none");

  // Inline folder search request normalizes quotes and assigns a fresh requestId.
  fireEvent.click(
    view.getByRole("button", { name: "Request folder search handoff" }),
  );
  expect(view.getByTestId("handoff-state").textContent).toBe("none");
  fireEvent.click(view.getByRole("button", { name: "Select doc-c" }));
  expect(view.getByTestId("handoff-state").textContent).toBe("2:budget plan");

  // Navigating away to another document before consuming drops the stale request.
  fireEvent.click(view.getByRole("button", { name: "Select doc-b" }));
  expect(view.getByTestId("handoff-state").textContent).toBe("none");
  fireEvent.click(view.getByRole("button", { name: "Select doc-c" }));
  expect(view.getByTestId("handoff-state").textContent).toBe("none");

  // Leaving a delivering document back to a folder (null) also drops an
  // unconsumed handoff so reopening the document later starts clean.
  fireEvent.click(
    view.getByRole("button", { name: "Request folder search handoff" }),
  );
  expect(view.getByTestId("handoff-state").textContent).toBe("3:budget plan");
  fireEvent.click(view.getByRole("button", { name: "Select folder" }));
  expect(view.getByTestId("handoff-state").textContent).toBe("none");
  fireEvent.click(view.getByRole("button", { name: "Select doc-c" }));
  expect(view.getByTestId("handoff-state").textContent).toBe("none");
});
