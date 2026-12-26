import { afterEach, describe, expect, test } from "bun:test";
import { fireEvent, waitFor } from "@testing-library/react";
import {
  clickHistoryAndWaitForExplorerRoute,
  clickHistoryAndWaitForQuery,
  openDocumentAndWaitForExplorerRoute,
  queryDocumentRow,
  readResultScrollTop,
  readSearchBoxValue,
  searchAndWaitForDocument,
  setResultScrollTop,
  waitForDocumentRow,
  waitForEnabledCurrentFolderButton,
  withRoutedSearchShell,
} from "../../../test/helpers/search/searchShellHarness";
import { createSpyCleanup } from "../../../test/helpers/search/searchTestHarness";
import {
  clickHistoryButton,
  seedSearchNote,
} from "../../../test/helpers/searchHistoryRestoreTestUtils";
import { SEARCH_LABELS } from "./labels";

const spies = createSpyCleanup();

afterEach(() => spies.reset());

describe("Search routed Back/Forward restoration", () => {
  test("restores query, scope, filters, sort, and scroll position when drilling into a document and going Back", async () => {
    await withRoutedSearchShell(
      "search-restore-core",
      spies,
      async ({ view }) => {
        // Wait for containerStore hydration so Current folder scope is enabled.
        const currentFolderBtn = await waitForEnabledCurrentFolderButton(view);

        fireEvent.click(currentFolderBtn);
        fireEvent.click(
          view.getByLabelText(SEARCH_LABELS.includeSubfoldersLabel),
        );
        fireEvent.click(
          view.getByRole("combobox", {
            name: SEARCH_LABELS.documentTypeFilterLabel,
          }),
        );
        fireEvent.click(view.getByRole("option", { name: "Note" }));
        await searchAndWaitForDocument(view, "Roadmap", "doc-roadmap");

        fireEvent.click(
          view.getByRole("button", { name: SEARCH_LABELS.nameColumn }),
        );
        expect(
          view
            .getByRole("columnheader", { name: SEARCH_LABELS.nameColumn })
            .getAttribute("aria-sort"),
        ).toBe("ascending");
        setResultScrollTop(view, 180);

        // Plaintext query must never appear in the browser URL.
        expect(window.location.pathname).toBe(
          "/app/search/containers/folder-root",
        );
        expect(window.location.href).not.toContain("Roadmap");

        await openDocumentAndWaitForExplorerRoute(
          view,
          "doc-roadmap",
          "containers/folder-root/documents/doc-roadmap",
        );
        expect(view.queryByRole("searchbox")).toBeNull();

        clickHistoryButton(view, "Back");
        await waitFor(() => {
          expect(view.queryByRole("searchbox")).not.toBeNull();
        });
        expect(readSearchBoxValue(view)).toBe("Roadmap");
        expect(
          (
            view.getByLabelText(
              SEARCH_LABELS.includeSubfoldersLabel,
            ) as HTMLInputElement
          ).checked,
        ).toBe(false);
        expect(
          view.getByRole("combobox", {
            name: SEARCH_LABELS.documentTypeFilterLabel,
          }).textContent,
        ).toContain("Note");
        expect(
          view
            .getByRole("columnheader", { name: SEARCH_LABELS.nameColumn })
            .getAttribute("aria-sort"),
        ).toBe("ascending");
        expect(queryDocumentRow(view, "doc-roadmap")).not.toBeNull();
        expect(readResultScrollTop(view)).toBe(180);
      },
    );
  });

  test("handles multi-hop Back, Back -> Forward -> Back, and independent fresh Explorer folder searches", async () => {
    await withRoutedSearchShell(
      "search-restore-multihop",
      spies,
      async ({ view }) => {
        const roadmapRoute = "containers/folder-root/documents/doc-roadmap";
        await searchAndWaitForDocument(view, "994411", "doc-roadmap");
        await openDocumentAndWaitForExplorerRoute(
          view,
          "doc-roadmap",
          roadmapRoute,
        );
        fireEvent.click(view.getByRole("button", { name: "Open Info" }));
        expect(view.getByTestId("explorer-route").textContent).toBe(
          `${roadmapRoute}/info`,
        );

        // Multi-hop Back: Info -> Document -> Search ("994411").
        await clickHistoryAndWaitForExplorerRoute(view, "Back", roadmapRoute);
        await clickHistoryAndWaitForQuery(view, "Back", "994411");

        // Forward -> Back again still restores "994411" (not one-shot).
        await clickHistoryAndWaitForExplorerRoute(
          view,
          "Forward",
          roadmapRoute,
        );
        await clickHistoryAndWaitForQuery(view, "Back", "994411");

        // Forward to Explorer -> fresh folder Search via bus starts clean.
        await clickHistoryAndWaitForExplorerRoute(
          view,
          "Forward",
          roadmapRoute,
        );
        fireEvent.click(
          view.getByRole("button", { name: "Search Work Folder" }),
        );
        await waitFor(() => {
          expect(view.queryByRole("searchbox")).not.toBeNull();
        });
        expect(readSearchBoxValue(view)).toBe("");

        // Search "Budget" in Work, drill into doc-budget, then walk Back.
        await searchAndWaitForDocument(view, "Budget", "doc-budget");
        await openDocumentAndWaitForExplorerRoute(
          view,
          "doc-budget",
          "containers/folder-work/documents/doc-budget",
        );

        await clickHistoryAndWaitForQuery(view, "Back", "Budget");
        await clickHistoryAndWaitForExplorerRoute(view, "Back", roadmapRoute);
        await clickHistoryAndWaitForQuery(view, "Back", "994411");
      },
    );
  });

  test("restores Search after Open containing folder and drops cache on DomainScope rotation", async () => {
    await withRoutedSearchShell(
      "search-restore-folder-and-lock",
      spies,
      async ({ rotateDomainScope, view }) => {
        await searchAndWaitForDocument(view, "Roadmap", "doc-roadmap");
        fireEvent.click(
          view.getByRole("button", {
            name: `${SEARCH_LABELS.actionsButtonPrefix} Quarterly Roadmap`,
          }),
        );
        fireEvent.click(
          view.getByRole("button", {
            name: SEARCH_LABELS.openContainingFolderAction,
          }),
        );
        await waitFor(() => {
          expect(view.getByTestId("explorer-route").textContent).toBe(
            "items/folder-root",
          );
        });
        await clickHistoryAndWaitForQuery(view, "Back", "Roadmap");

        // Rotate domainScope (keyring lock / identity switch) -> Back starts clean.
        await openDocumentAndWaitForExplorerRoute(
          view,
          "doc-roadmap",
          "containers/folder-root/documents/doc-roadmap",
        );
        rotateDomainScope();
        clickHistoryButton(view, "Back");
        await waitFor(() => {
          expect(view.queryByRole("searchbox")).not.toBeNull();
        });
        expect(readSearchBoxValue(view)).toBe("");
      },
    );
  });

  test("shows restored rows immediately on Back and refreshes from SQLite for edits made while away", async () => {
    await withRoutedSearchShell(
      "search-restore-refresh",
      spies,
      async ({ engineClient, view }) => {
        await searchAndWaitForDocument(view, "Roadmap", "doc-roadmap");
        await openDocumentAndWaitForExplorerRoute(
          view,
          "doc-roadmap",
          "containers/folder-root/documents/doc-roadmap",
        );

        // Simulate adding another matching note while away in Explorer.
        await seedSearchNote(engineClient, {
          containerId: "folder-root",
          id: "doc-roadmap-v2",
          text: "Updated Roadmap\nSecond roadmap note",
          title: "Updated Roadmap",
        });

        clickHistoryButton(view, "Back");
        // Frame 0 already renders the restored result without flashing the empty prompt.
        expect(view.queryByText(SEARCH_LABELS.emptyPromptTitle)).toBeNull();
        expect(queryDocumentRow(view, "doc-roadmap")).not.toBeNull();

        // Background SQLite re-query picks up the newly added matching note.
        await waitForDocumentRow(view, "doc-roadmap-v2");
      },
    );
  });

  test("restores distinct rows and scroll positions cleanly across Search -> Search Back/Forward with equal result counts", async () => {
    await withRoutedSearchShell(
      "search-restore-search-to-search",
      spies,
      async ({ view }) => {
        // Entry 1 (/app/search): 1 result (doc-roadmap), scrolled to 180.
        await searchAndWaitForDocument(view, "Roadmap", "doc-roadmap");
        setResultScrollTop(view, 180);

        // Push a second Search entry directly while Search stays the active app.
        fireEvent.click(view.getByRole("button", { name: "Push Work Search" }));
        expect(window.location.pathname).toBe(
          "/app/search/containers/folder-work",
        );
        expect(readSearchBoxValue(view)).toBe("");
        expect(queryDocumentRow(view, "doc-roadmap")).toBeNull();

        // Entry 2 (/app/search/containers/folder-work): also 1 result (doc-budget), scrolled to 40.
        await searchAndWaitForDocument(view, "Budget", "doc-budget");
        setResultScrollTop(view, 40);

        // Back to Entry 1: frame 0 shows Roadmap rows (never Budget's) and scrollTop 180.
        clickHistoryButton(view, "Back");
        expect(readSearchBoxValue(view)).toBe("Roadmap");
        expect(queryDocumentRow(view, "doc-roadmap")).not.toBeNull();
        expect(queryDocumentRow(view, "doc-budget")).toBeNull();
        expect(readResultScrollTop(view)).toBe(180);

        // Forward to Entry 2: Budget's snapshot was not clobbered, and scrollTop 40 restores.
        clickHistoryButton(view, "Forward");
        expect(readSearchBoxValue(view)).toBe("Budget");
        expect(queryDocumentRow(view, "doc-budget")).not.toBeNull();
        expect(queryDocumentRow(view, "doc-roadmap")).toBeNull();
        expect(readResultScrollTop(view)).toBe(40);
      },
    );
  });
});
