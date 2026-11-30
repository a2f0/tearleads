import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type ContainerNode,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import {
  alphaNoteRow,
  containerB,
  containerDetailElement,
  createDeferredDocumentQueries,
  idleUploadManager,
  renderContainerDetail,
  settlePendingItemWindow,
} from "../../../../test/helpers/explorer/containerDetailFixtures";
import { createRealSearchSdkFixture } from "../../../../test/helpers/realSearchSdkFixture";
import { getExplorerVisibleSystemSlots } from "../../../stores/explorer/ExplorerSystemContainers";
import { createExplorerOrphanedDocumentsNode } from "../../../stores/explorer/orphanedDocuments";
import {
  deriveBuiltInSystemContainers,
  deriveUserSystemContainers,
  type UserSystemContainer,
} from "../../../stores/systemContainers";
import { SEARCH_RESULT_LABELS } from "../../shared/search/searchResultLabels";
import { ExplorerItemViewProvider } from "../detail/item-views/explorerItemViewContext";
import type { ExplorerUploadManager } from "../hooks/useExplorerUploadManager";
import { EXPLORER_LABELS } from "../labels";

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
});

// The folder the real-SDK fixture seeds, as Explorer's tree hands it to the
// container pane.
const homeFolder: ContainerNode = {
  id: "folder-root",
  kind: "container",
  name: "Home",
  organizationId: "org-1",
  parentId: null,
  syncState: syncedContainerDocumentObjectSyncState,
};

const ROADMAP_MATCH = '[data-document-local-id="doc-roadmap"]';

async function renderHomeFolder(
  dbName: string,
  systemContainers?: {
    readonly userSystemContainers: ReadonlyArray<UserSystemContainer>;
    readonly visibleSystemSlots: ReadonlySet<ContainerSystemSlot>;
  },
) {
  const fixture = await createRealSearchSdkFixture(dbName, {
    includeRoadmapDoc: true,
    userSystemContainers: systemContainers?.userSystemContainers,
  });
  activeSpies.push(...fixture.spies);
  const openedDocuments: Array<[string, string]> = [];
  const openedFolders: Array<string | null> = [];
  // The folder's own listing never settles, so "Loading..." marks it on screen.
  const { documentQueries, pending } = createDeferredDocumentQueries();
  const folderElement = (
    selectedNode: ContainerNode,
    uploadManager: ExplorerUploadManager = idleUploadManager,
  ) =>
    containerDetailElement({
      ...renderContainerDetail({ documentQueries, selectedNode }),
      uploadManager,
      visibleSystemSlots: systemContainers?.visibleSystemSlots,
      selectDocumentProjection: (documentId, containerId) => {
        openedDocuments.push([documentId, containerId]);
      },
      setSelectedId: (id) => {
        openedFolders.push(id);
      },
    });
  const view = render(folderElement(homeFolder));
  const input = view.getByRole("searchbox", {
    name: EXPLORER_LABELS.folderSearchInputLabel,
  }) as HTMLInputElement;
  const dispose = () => {
    view.unmount();
    fixture.sdk.dispose();
    fixture.database.close();
  };

  return {
    dispose,
    fixture,
    folderElement,
    input,
    openedDocuments,
    openedFolders,
    pending,
    view,
  };
}

function waitForMatch(container: HTMLElement): Promise<HTMLElement> {
  return waitFor(() => {
    const match = container.querySelector<HTMLElement>(ROADMAP_MATCH);
    if (!match) {
      throw new Error("Expected the roadmap match.");
    }
    return match;
  });
}

test("the folder header searches in place and opens a match in Explorer", async () => {
  const { dispose, fixture, input, openedDocuments, view } =
    await renderHomeFolder("explorer-folder-search-open");
  try {
    expect(view.getByText("Loading...")).toBeTruthy();

    fireEvent.change(input, { target: { value: "994411" } });
    // The pane says it is searching until the first matches settle.
    await waitFor(() => {
      expect(
        view.getByText(EXPLORER_LABELS.folderSearchSearchingTitle),
      ).toBeTruthy();
    });
    const match = await waitForMatch(view.container);
    expect(
      view.queryByText(EXPLORER_LABELS.folderSearchSearchingTitle),
    ).toBeNull();

    // The matches replace the folder's listing rather than opening Search.
    expect(
      view.getByRole("table", { name: SEARCH_RESULT_LABELS.resultsTableLabel }),
    ).toBeTruthy();
    expect(view.queryByText("Loading...")).toBeNull();

    fireEvent.click(match);
    expect(openedDocuments).toEqual([["doc-roadmap", "folder-root"]]);

    // Escape empties the box and brings the listing back.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("");
    expect(view.container.querySelector(ROADMAP_MATCH)).toBeNull();
    expect(view.getByText("Loading...")).toBeTruthy();
    expect(fixture.loggedErrors).toEqual([]);
  } finally {
    dispose();
  }
});

test("a match's menu opens it or its folder in Explorer, and a miss says so", async () => {
  const { dispose, input, openedDocuments, openedFolders, view } =
    await renderHomeFolder("explorer-folder-search-menu");
  try {
    fireEvent.change(input, { target: { value: "Roadmap" } });
    const match = await waitForMatch(view.container);

    fireEvent.contextMenu(match);
    expect(
      view.queryByRole("button", {
        name: SEARCH_RESULT_LABELS.searchInContainingFolderAction,
      }),
    ).toBeNull();
    fireEvent.click(
      view.getByRole("button", {
        name: EXPLORER_LABELS.folderSearchOpenAction,
      }),
    );
    expect(openedDocuments).toEqual([["doc-roadmap", "folder-root"]]);

    // The match's folder is the open one, so opening it ends the search and
    // shows the folder's items rather than leaving the matches on screen.
    fireEvent.contextMenu(match);
    fireEvent.click(
      view.getByRole("button", {
        name: SEARCH_RESULT_LABELS.openContainingFolderAction,
      }),
    );
    expect(openedFolders).toEqual(["folder-root"]);
    expect(input.value).toBe("");
    expect(view.container.querySelector(ROADMAP_MATCH)).toBeNull();
    expect(view.getByText("Loading...")).toBeTruthy();

    fireEvent.change(input, { target: { value: "no such words anywhere" } });
    await waitFor(() => {
      expect(
        view.getByText(EXPLORER_LABELS.folderSearchNoMatchesDescription),
      ).toBeTruthy();
    });
    expect(view.container.querySelector(ROADMAP_MATCH)).toBeNull();
  } finally {
    dispose();
  }
});

test("opening another folder clears the search and shows its items", async () => {
  const { dispose, folderElement, input, view } = await renderHomeFolder(
    "explorer-folder-search-navigate",
  );
  try {
    fireEvent.change(input, { target: { value: "Roadmap" } });
    await waitForMatch(view.container);

    view.rerender(folderElement(containerB));
    expect(
      (
        view.getByRole("searchbox", {
          name: EXPLORER_LABELS.folderSearchInputLabel,
        }) as HTMLInputElement
      ).value,
    ).toBe("");
    expect(view.container.querySelector(ROADMAP_MATCH)).toBeNull();
    expect(view.getByText("Loading...")).toBeTruthy();
  } finally {
    dispose();
  }
});

test("ArrowDown and ArrowUp move between the header box and the listing or matches", async () => {
  const betaNoteRow = {
    ...alphaNoteRow,
    documentId: "beta-doc",
    localId: "beta-local",
    name: "Beta Note",
  };
  const { dispose, input, pending, view } = await renderHomeFolder(
    "explorer-folder-search-arrow-down",
  );
  try {
    while (pending.length > 0) {
      await settlePendingItemWindow(pending, {
        rows: [alphaNoteRow, betaNoteRow],
        totalCount: 2,
      });
    }
    const alphaRow = view.getByRole("button", { name: alphaNoteRow.name });
    const betaRow = view.getByRole("button", { name: betaNoteRow.name });
    // fireEvent returns false when the handler took the key.
    expect(fireEvent.keyDown(input, { key: "ArrowDown" })).toBe(false);
    expect(document.activeElement).toBe(alphaRow);

    // ArrowDown steps to the second row; ArrowUp steps back to the top row and
    // then back into the header search box.
    expect(fireEvent.keyDown(alphaRow, { key: "ArrowDown" })).toBe(false);
    expect(document.activeElement).toBe(betaRow);
    expect(fireEvent.keyDown(betaRow, { key: "ArrowUp" })).toBe(false);
    expect(document.activeElement).toBe(alphaRow);
    expect(fireEvent.keyDown(alphaRow, { key: "ArrowUp" })).toBe(false);
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: "Roadmap" } });
    const match = await waitForMatch(view.container);
    expect(fireEvent.keyDown(input, { key: "ArrowDown" })).toBe(false);
    expect(document.activeElement).toBe(match);
    expect(fireEvent.keyDown(match, { key: "ArrowUp" })).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe("Roadmap".length);

    // With nothing listed, the key is left to the browser.
    fireEvent.change(input, { target: { value: "no such words anywhere" } });
    await waitFor(() => {
      expect(
        view.getByText(EXPLORER_LABELS.folderSearchNoMatchesDescription),
      ).toBeTruthy();
    });
    expect(fireEvent.keyDown(input, { key: "ArrowDown" })).toBe(true);
  } finally {
    dispose();
  }
});

test("an import into the folder keeps its status line while the folder is searched", async () => {
  const { dispose, folderElement, input, view } = await renderHomeFolder(
    "explorer-folder-search-import",
  );
  try {
    view.rerender(
      folderElement(homeFolder, {
        ...idleUploadManager,
        isImporting: true,
        run: {
          containerId: homeFolder.id,
          error: null,
          progress: {
            completedCount: 1,
            failedCount: 0,
            importedCount: 1,
            totalCount: 3,
          },
          status: "running",
        },
      }),
    );
    fireEvent.change(input, { target: { value: "Roadmap" } });
    await waitForMatch(view.container);

    expect(view.getByText("Importing 1/3 files...")).toBeTruthy();
    expect(
      view.getByRole("button", {
        name: EXPLORER_LABELS.fileImportCancelAction,
      }),
    ).toBeTruthy();
  } finally {
    dispose();
  }
});

test("the folder search sees the system containers Explorer lists, built-in ones included", async () => {
  const builtInSlots = (
    await deriveBuiltInSystemContainers({ organizationId: "org-1" })
  ).map((container) => container.systemSlot);
  expect(builtInSlots.length).toBeGreaterThan(0);
  const userSystemContainers = await deriveUserSystemContainers({
    organizationId: "org-1",
    rootContainerId: null,
    signingPrivateKey: new Uint8Array(32).fill(7),
  });
  // What Explorer lists with the built-in-system-containers flag on.
  const visibleSystemSlots = getExplorerVisibleSystemSlots(
    userSystemContainers,
    builtInSlots,
  );
  const { dispose, fixture, input, view } = await renderHomeFolder(
    "explorer-folder-search-built-in",
    { userSystemContainers, visibleSystemSlots },
  );
  const searchedSlots: Array<ReadonlyArray<string>> = [];
  const searchDocuments = fixture.sdk.containerContents.searchDocuments.bind(
    fixture.sdk.containerContents,
  );
  activeSpies.push(
    spyOn(fixture.sdk.containerContents, "searchDocuments").mockImplementation(
      (input) => {
        searchedSlots.push(input.visibleSystemSlots ?? []);
        return searchDocuments(input);
      },
    ),
  );
  try {
    fireEvent.change(input, { target: { value: "Roadmap" } });
    await waitForMatch(view.container);
    // From the first search on, so none settles blind to a built-in folder.
    expect(searchedSlots.length).toBeGreaterThan(0);
    for (const slots of searchedSlots) {
      expect([...slots].sort()).toEqual([...visibleSystemSlots].sort());
    }
  } finally {
    dispose();
  }
});

test("a failed folder search shows its error instead of searching forever", async () => {
  const { dispose, fixture, input, view } = await renderHomeFolder(
    "explorer-folder-search-failure",
  );
  activeSpies.push(
    spyOn(fixture.sdk.containerContents, "searchDocuments").mockRejectedValue(
      new Error("search index exploded"),
    ),
  );
  try {
    fireEvent.change(input, { target: { value: "Roadmap" } });
    await waitFor(() => {
      expect(view.getByRole("alert").textContent).toBe("search index exploded");
    });
    expect(
      view.queryByText(EXPLORER_LABELS.folderSearchSearchingTitle),
    ).toBeNull();
    expect(view.container.querySelector(ROADMAP_MATCH)).toBeNull();
    expect(fixture.loggedErrors.length).toBeGreaterThan(0);
  } finally {
    dispose();
  }
});

test("files dropped on the matches import into the open folder", async () => {
  const { dispose, folderElement, input, view } = await renderHomeFolder(
    "explorer-folder-search-drop",
  );
  const imports: Array<[string, number]> = [];
  try {
    view.rerender(
      folderElement(homeFolder, {
        ...idleUploadManager,
        startImport: (containerId, files) => {
          imports.push([containerId, files.length]);
        },
      }),
    );
    fireEvent.change(input, { target: { value: "Roadmap" } });
    await waitForMatch(view.container);

    const results = view.getByRole("table", {
      name: SEARCH_RESULT_LABELS.resultsTableLabel,
    });
    // fireEvent returns false when a handler took the drop from the browser.
    expect(
      fireEvent.drop(results, {
        dataTransfer: {
          files: [new File(["content"], "note.txt")],
          types: ["Files"],
        },
      }),
    ).toBe(false);
    expect(imports).toEqual([["folder-root", 1]]);
  } finally {
    dispose();
  }
});

test("Explorer item grid returns to the header search box on ArrowUp, while recovery collection stays on row 0", async () => {
  const originalClientWidth = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientWidth",
  );
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 390,
  });
  const betaNoteRow = {
    ...alphaNoteRow,
    documentId: "beta-doc",
    localId: "beta-local",
    name: "Beta Note",
  };
  const { documentQueries, pending } = createDeferredDocumentQueries();
  try {
    const gridView = render(
      <ExplorerItemViewProvider value="grid">
        {containerDetailElement({
          ...renderContainerDetail({
            documentQueries,
            selectedNode: homeFolder,
          }),
        })}
      </ExplorerItemViewProvider>,
    );
    while (pending.length > 0) {
      await settlePendingItemWindow(pending, {
        rows: [alphaNoteRow, betaNoteRow],
        totalCount: 2,
      });
    }
    const searchInput = gridView.getByRole("searchbox", {
      name: EXPLORER_LABELS.folderSearchInputLabel,
    });
    const alphaTile = gridView.getByRole("button", { name: alphaNoteRow.name });
    const betaTile = gridView.getByRole("button", { name: betaNoteRow.name });

    expect(fireEvent.keyDown(searchInput, { key: "ArrowDown" })).toBe(false);
    expect(document.activeElement).toBe(alphaTile);
    expect(fireEvent.keyDown(alphaTile, { key: "ArrowRight" })).toBe(false);
    expect(document.activeElement).toBe(betaTile);
    expect(fireEvent.keyDown(betaTile, { key: "ArrowUp" })).toBe(false);
    expect(document.activeElement).toBe(searchInput);
    gridView.unmount();

    // Recovery collection omits the header search box, so ArrowUp stays on row 0.
    const orphanedNode = createExplorerOrphanedDocumentsNode(
      "org-1",
      "Orphaned",
    );
    const recoveryQueries = {
      ...documentQueries,
      listRecoveryFolderMoveIds: async () => [],
      listRecoveryFolders: async () => [],
    };
    const recoveryView = render(
      containerDetailElement({
        ...renderContainerDetail({
          documentQueries: recoveryQueries,
          selectedNode: orphanedNode,
        }),
      }),
    );
    while (pending.length > 0) {
      await settlePendingItemWindow(pending, {
        rows: [{ ...alphaNoteRow, containerId: null }],
        totalCount: 1,
      });
    }
    const orphanRow = recoveryView.getByRole("button", {
      name: alphaNoteRow.name,
    });
    orphanRow.focus();
    expect(fireEvent.keyDown(orphanRow, { key: "ArrowUp" })).toBe(false);
    expect(document.activeElement).toBe(orphanRow);
    recoveryView.unmount();
  } finally {
    if (originalClientWidth) {
      Object.defineProperty(
        HTMLElement.prototype,
        "clientWidth",
        originalClientWidth,
      );
    }
  }
});
