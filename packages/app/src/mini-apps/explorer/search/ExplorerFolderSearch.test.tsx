import { afterEach, expect, test } from "bun:test";
import {
  type ContainerNode,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import {
  containerB,
  containerDetailElement,
  createDeferredDocumentQueries,
  renderContainerDetail,
} from "../../../../test/helpers/explorer/containerDetailFixtures";
import { createRealSearchSdkFixture } from "../../../../test/helpers/realSearchSdkFixture";
import { SEARCH_RESULT_LABELS } from "../../shared/search/searchResultLabels";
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

async function renderHomeFolder(dbName: string) {
  const fixture = await createRealSearchSdkFixture(dbName, {
    includeRoadmapDoc: true,
  });
  activeSpies.push(...fixture.spies);
  const openedDocuments: Array<[string, string]> = [];
  const openedFolders: Array<string | null> = [];
  // The folder's own listing never settles, so "Loading..." marks it on screen.
  const { documentQueries } = createDeferredDocumentQueries();
  const folderElement = (selectedNode: ContainerNode) =>
    containerDetailElement({
      ...renderContainerDetail({ documentQueries, selectedNode }),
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
    const match = await waitForMatch(view.container);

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
        name: SEARCH_RESULT_LABELS.openContainingFolderAction,
      }),
    );
    expect(openedFolders).toEqual(["folder-root"]);

    fireEvent.contextMenu(match);
    fireEvent.click(
      view.getByRole("button", {
        name: EXPLORER_LABELS.folderSearchOpenAction,
      }),
    );
    expect(openedDocuments).toEqual([["doc-roadmap", "folder-root"]]);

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
