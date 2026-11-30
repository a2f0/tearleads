import { afterEach, expect, test } from "bun:test";
import {
  type ContainerNode,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  alphaNoteRow,
  containerDetailElement,
  createDeferredDocumentQueries,
  renderContainerDetail,
  settlePendingItemWindow,
} from "../../../../test/helpers/explorer/containerDetailFixtures";
import { createExplorerOrphanedDocumentsNode } from "../../../stores/explorer/orphanedDocuments";
import { ExplorerItemViewProvider } from "../detail/item-views/explorerItemViewContext";
import { EXPLORER_LABELS } from "../labels";

afterEach(cleanup);

const homeFolder: ContainerNode = {
  id: "folder-root",
  kind: "container",
  name: "Home",
  organizationId: "org-1",
  parentId: null,
  syncState: syncedContainerDocumentObjectSyncState,
};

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
    } else {
      delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    }
  }
});
