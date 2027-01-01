import { afterEach, expect, test } from "bun:test";
import type { DocumentInfo } from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import { createElement } from "react";
import {
  documentInfo,
  documentSummary,
  panelProps,
  renderDocumentInfoPanel,
} from "../../../../../test/helpers/explorer/documentInfoPanelFixtures";
import type { ExplorerAttributionProfileHydrationRequester } from "../../hooks/explorerAttributionReadModel";
import { ExplorerDocumentInfoPanel } from "./ExplorerDocumentInfoPanel";

afterEach(() => cleanup());

function openAttributionTab(view: ReturnType<typeof renderDocumentInfoPanel>) {
  fireEvent.click(view.getByRole("tab", { name: "Attribution" }));
}

test("the document info header shows the document type's icon", async () => {
  const headerIcon = (view: ReturnType<typeof renderDocumentInfoPanel>) =>
    view.container
      .querySelector(".mini-app-header .explorer-detail-header-icon")
      ?.getAttribute("data-icon");

  // Opened from the document: its summary names the kind at once.
  const opened = renderDocumentInfoPanel({
    fallbackDocumentSummary: { ...documentSummary, documentKind: "contact" },
  });
  expect(headerIcon(opened)).toBe("contact");
  await opened.findByText("General Details");
  opened.unmount();

  // A cold link holds the default glyph until the loaded info names the kind.
  const cold = renderDocumentInfoPanel({
    fallbackDocumentSummary: null,
    loadDocumentInfo: async () => ({
      ...documentInfo,
      local: { ...documentInfo.local, documentKind: "passport" },
    }),
    loadDocumentSummary: async () => null,
  });
  expect(headerIcon(cold)).toBe("note");
  await waitFor(() => expect(headerIcon(cold)).toBe("passport"));
});

test("attribution sections live on their own tab, not the general tab", async () => {
  const view = renderDocumentInfoPanel({
    fallbackDocumentSummary: documentSummary,
  });

  await view.findByText("General Details");
  expect(view.queryByText("Contributors")).toBeNull();

  openAttributionTab(view);

  expect(await view.findByText("Contributors")).toBeTruthy();
  expect(view.queryByText("General Details")).toBeNull();
});

test("attribution tab names each writer and keeps the signing identity on the tooltip", async () => {
  const alice = { writerKeyFingerprint: "fp-alice", writerUserId: "alice" };
  const view = renderDocumentInfoPanel({
    attributionUserLabelResolver: (userId) =>
      userId === "alice" ? "Alice" : null,
    fallbackDocumentSummary: documentSummary,
    loadDocumentInfo: async () => ({
      ...documentInfo,
      attribution: {
        ...documentInfo.attribution,
        characterBlame: {
          totalCharacterCount: 6,
          unattributedCharacterCount: 0,
          writers: [{ ...alice, characterCount: 6 }],
        },
        contributors: [{ ...alice, opCount: 4 }],
        fieldBlame: [{ ...alice, fieldKey: "firstName" }],
      },
    }),
  });
  openAttributionTab(view);

  for (const value of ["4 ops", "6 characters"]) {
    const cell = await view.findByText(value);
    expect(cell.title).toBe("Alice · alice · fp-alice");
    expect(cell.previousElementSibling?.textContent).toBe("Alice");
  }
  const field = view.getByText("First Name").nextElementSibling;
  expect(field?.textContent).toBe("Alice");
});

test("attribution tab shows local-first attribution even without remote info", async () => {
  const view = renderDocumentInfoPanel({
    fallbackDocumentSummary: documentSummary,
    loadDocumentInfo: async () => ({ ...documentInfo, remoteInfo: null }),
  });

  await view.findByText("General Details");
  openAttributionTab(view);

  expect(await view.findByText("7 ops")).toBeTruthy();
});

test("attribution tab reports unavailable when local attribution could not be read", async () => {
  const view = renderDocumentInfoPanel({
    fallbackDocumentSummary: documentSummary,
    loadDocumentInfo: async () => ({
      ...documentInfo,
      attribution: null,
      remoteInfo: null,
    }),
  });

  await view.findByText("General Details");
  openAttributionTab(view);

  expect(
    await view.findByText(
      "Edit attribution could not be loaded. Try again after the next refresh.",
    ),
  ).toBeTruthy();
});

test("document info hides edit ranges until the feature flag is enabled", async () => {
  const view = renderDocumentInfoPanel({
    fallbackDocumentSummary: documentSummary,
  });

  openAttributionTab(view);
  await view.findByText("Contributors");
  expect(view.queryByText("Edit Ranges")).toBeNull();
  expect(view.queryByRole("button", { name: "Show edit ranges" })).toBeNull();
});

test("document info requests profile hydration for its contributors", async () => {
  const requests: Parameters<ExplorerAttributionProfileHydrationRequester>[0][] =
    [];

  renderDocumentInfoPanel({
    fallbackDocumentSummary: documentSummary,
    requestAttributionProfileHydration: (request) => {
      requests.push(request);
    },
  });

  await waitFor(() =>
    expect(requests).toEqual([
      {
        contributorUserIds: ["writer-1"],
        documentId: "document-1",
      },
    ]),
  );
});

test("document info expands local SQLite edit ranges without remote pagination", async () => {
  const view = renderDocumentInfoPanel({
    fallbackDocumentSummary: documentSummary,
    showDocumentEditRanges: true,
  });

  openAttributionTab(view);
  await view.findByRole("button", { name: "Show edit ranges" });
  expect(view.container.querySelector("table")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Show edit ranges" }));

  expect(await view.findByText("update-1")).toBeTruthy();
});

test("document info links tab renders linked containers", async () => {
  const view = renderDocumentInfoPanel({
    fallbackDocumentSummary: documentSummary,
  });

  expect(view.queryByText("Linked Containers")).toBeNull();
  fireEvent.click(view.getByRole("tab", { name: "Links" }));

  await waitFor(() => {
    expect(
      view.getByRole("button", { name: "Actions for Archive" }),
    ).toBeTruthy();
  });
  expect(view.queryByText("Active")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Actions for Archive" }));
  expect(view.queryByRole("button", { name: /make active/i })).toBeNull();
  expect(view.getByText("Authorizing Containers")).toBeTruthy();
});

test("document info links tab restores activation controls when enabled", async () => {
  const activatedContainers: Array<[string, string]> = [];
  const view = renderDocumentInfoPanel({
    activateLinkedContainer: async (documentId, targetContainerId) => {
      activatedContainers.push([documentId, targetContainerId]);
      return { ...documentSummary, containerId: targetContainerId };
    },
    fallbackDocumentSummary: documentSummary,
    showLinkedDocumentActivationControls: true,
  });

  fireEvent.click(view.getByRole("tab", { name: "Links" }));

  await waitFor(() => {
    expect(view.getByText("Active")).toBeTruthy();
  });
  fireEvent.click(view.getByRole("button", { name: "Actions for Archive" }));
  fireEvent.click(view.getByRole("button", { name: "Make Active" }));

  await waitFor(() => {
    expect(activatedContainers).toEqual([
      ["local-document-1", "archive-container"],
    ]);
  });
});

test("document info loads a summary for the routed document", async () => {
  const loadedLocalIds: string[] = [];
  renderDocumentInfoPanel({
    fallbackDocumentSummary: null,
    loadDocumentSummary: async (localId) => {
      loadedLocalIds.push(localId);
      return documentSummary;
    },
  });

  await waitFor(() => {
    expect(loadedLocalIds).toEqual(["local-document-1"]);
  });
});

test("document info hides a prior document while the next document loads", async () => {
  const pendingDocumentInfo = new Promise<DocumentInfo>(() => undefined);
  const loadDocumentInfo = (localId: string): Promise<DocumentInfo> =>
    localId === "local-document-1"
      ? Promise.resolve(documentInfo)
      : pendingDocumentInfo;
  const view = renderDocumentInfoPanel({
    fallbackDocumentSummary: documentSummary,
    loadDocumentInfo,
  });
  await view.findByTitle("document-1");

  view.rerender(
    createElement(
      ExplorerDocumentInfoPanel,
      panelProps({
        fallbackDocumentSummary: null,
        loadDocumentInfo,
        loadDocumentSummary: async () => null,
        localId: "local-document-2",
      }),
    ),
  );

  expect(view.queryByTitle("document-1")).toBeNull();
  expect(view.getByText("Loading...")).toBeTruthy();
});

test("document info retains same-document data during a refresh", async () => {
  const view = renderDocumentInfoPanel({
    fallbackDocumentSummary: documentSummary,
  });
  await view.findByTitle("document-1");

  view.rerender(
    createElement(
      ExplorerDocumentInfoPanel,
      panelProps({
        fallbackDocumentSummary: documentSummary,
        loadDocumentInfo: async () =>
          new Promise<DocumentInfo>(() => undefined),
      }),
    ),
  );

  expect(view.getByTitle("document-1")).toBeTruthy();
  expect(view.queryByText("Loading...")).toBeNull();
});

test("one trailing same-document refresh wins over its in-flight predecessor", async () => {
  let resolveInitial: ((info: DocumentInfo) => void) | undefined;
  let resolveRefresh: ((info: DocumentInfo) => void) | undefined;
  const initial = new Promise<DocumentInfo>((resolve) => {
    resolveInitial = resolve;
  });
  const refresh = new Promise<DocumentInfo>((resolve) => {
    resolveRefresh = resolve;
  });
  let loadCount = 0;
  const view = renderDocumentInfoPanel({
    fallbackDocumentSummary: documentSummary,
    loadDocumentInfo: () => {
      loadCount += 1;
      return initial;
    },
  });

  await waitFor(() => expect(loadCount).toBe(1));
  view.rerender(
    createElement(
      ExplorerDocumentInfoPanel,
      panelProps({
        fallbackDocumentSummary: {
          ...documentSummary,
          updatedAt: "2026-06-20T10:00:01.000Z",
        },
        loadDocumentInfo: () => {
          throw new Error("Superseded refresh must not start.");
        },
      }),
    ),
  );
  view.rerender(
    createElement(
      ExplorerDocumentInfoPanel,
      panelProps({
        fallbackDocumentSummary: {
          ...documentSummary,
          updatedAt: "2026-06-20T10:00:02.000Z",
        },
        loadDocumentInfo: () => {
          loadCount += 1;
          return refresh;
        },
      }),
    ),
  );

  expect(loadCount).toBe(1);
  await act(async () => {
    resolveInitial?.({
      ...documentInfo,
      local: { ...documentInfo.local, updatedAt: "stale" },
    });
  });
  await waitFor(() => expect(loadCount).toBe(2));
  expect(view.queryByTitle("stale")).toBeNull();

  await act(async () => {
    resolveRefresh?.({
      ...documentInfo,
      local: { ...documentInfo.local, updatedAt: "fresh" },
    });
  });
  expect(view.getByTitle("fresh")).toBeTruthy();
  expect(view.queryByTitle("stale")).toBeNull();
  expect(loadCount).toBe(2);
});

test("cross-document navigation starts immediately and ignores the old response", async () => {
  let resolveFirst: ((info: DocumentInfo) => void) | undefined;
  const first = new Promise<DocumentInfo>((resolve) => {
    resolveFirst = resolve;
  });
  const loadedLocalIds: string[] = [];
  const view = renderDocumentInfoPanel({
    fallbackDocumentSummary: documentSummary,
    loadDocumentInfo: async (localId) => {
      loadedLocalIds.push(localId);
      return first;
    },
  });
  await waitFor(() => expect(loadedLocalIds).toEqual(["local-document-1"]));

  view.rerender(
    createElement(
      ExplorerDocumentInfoPanel,
      panelProps({
        fallbackDocumentSummary: null,
        loadDocumentInfo: async (localId) => {
          loadedLocalIds.push(localId);
          return {
            ...documentInfo,
            local: {
              ...documentInfo.local,
              documentId: "document-2",
              localId,
            },
          };
        },
        localId: "local-document-2",
      }),
    ),
  );

  await waitFor(() =>
    expect(loadedLocalIds).toEqual(["local-document-1", "local-document-2"]),
  );
  expect(await view.findByTitle("document-2")).toBeTruthy();
  await act(async () => {
    resolveFirst?.(documentInfo);
  });
  expect(view.getByTitle("document-2")).toBeTruthy();
  expect(view.queryByTitle("document-1")).toBeNull();
});

test("document info reports a thrown detach and keeps the row's error label", async () => {
  const failure = new Error("detach failed");
  const logged: Array<[string | Error, unknown]> = [];
  const view = renderDocumentInfoPanel({
    fallbackDocumentSummary: documentSummary,
    logError: (message, cause) => {
      logged.push([message, cause]);
    },
    unlinkDocument: async () => {
      throw failure;
    },
  });

  fireEvent.click(view.getByRole("tab", { name: "Links" }));
  fireEvent.click(
    await view.findByRole("button", { name: "Actions for Archive" }),
  );
  fireEvent.click(view.getByRole("button", { name: "Detach…" }));
  fireEvent.click(
    within(view.getByRole("dialog")).getByRole("button", { name: "Detach" }),
  );

  await waitFor(() => {
    expect(logged).toEqual([
      ["Failed to detach the linked explorer container", failure],
    ]);
  });
  expect(view.getByText(/Failed to detach/)).toBeTruthy();
  expect(view.queryByRole("dialog")).toBeNull();
});
