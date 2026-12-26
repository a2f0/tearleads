import { afterEach, describe, expect, test } from "bun:test";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import { fireEvent, waitFor } from "@testing-library/react";
import { seedEngineSearchContainer } from "../../../test/helpers/realSearchSdkFixture";
import {
  openDocumentAndWaitForExplorerRoute,
  queryContainerRow,
  queryDocumentRow,
  readResultScrollTop,
  selectPortalTypeFilterOption,
  setResultScrollTop,
  waitForDocumentRow,
  waitForEnabledCurrentFolderButton,
  withRealSearchSdk,
  withRoutedSearchShell,
} from "../../../test/helpers/search/searchShellHarness";
import {
  createSpyCleanup,
  renderStandaloneSearch,
} from "../../../test/helpers/search/searchTestHarness";
import {
  clickHistoryButton,
  seedSearchNote,
} from "../../../test/helpers/searchHistoryRestoreTestUtils";
import { SEARCH_LABELS } from "./labels";

const spies = createSpyCleanup({ resetHistory: true });

afterEach(() => spies.reset());

describe("Search mini-app empty-query Enter submission", () => {
  test("pressing Enter on an empty search box returns all results respecting All folders, Trash, Current folder, subfolder, and type filters", async () => {
    const trashSlot = deriveOrganizationTrashSystemSlot("org-1");
    await withRealSearchSdk(
      "search-empty-enter-filters",
      spies,
      async ({ engineClient, loggedErrors, setView }) => {
        for (const folder of [
          { id: "folder-work", name: "Work", parentId: "folder-root" },
          { id: "folder-work-sub", name: "Specs", parentId: "folder-work" },
          {
            icon: "theme:trash",
            id: "folder-trash",
            name: "Trash",
            parentId: "folder-root",
            systemSlot: trashSlot,
          },
        ]) {
          await seedEngineSearchContainer(engineClient, folder);
        }
        for (const note of [
          {
            containerId: "folder-work",
            id: "doc-work",
            text: "Work Plan\nQ4 deliverables",
            title: "Work Plan",
          },
          {
            containerId: "folder-work-sub",
            id: "doc-sub",
            text: "Nested Spec\nArchitecture notes",
            title: "Nested Spec",
          },
          {
            containerId: "folder-trash",
            id: "doc-trash",
            text: "Old Draft\nDiscarded draft",
            title: "Old Draft",
          },
        ]) {
          await seedSearchNote(engineClient, note);
        }

        const mounted = renderStandaloneSearch();
        setView(mounted);
        const input = mounted.getByRole("searchbox") as HTMLInputElement;

        // Wait for containerStore hydration so Trash and folder scope are ready.
        const currentFolderBtn =
          await waitForEnabledCurrentFolderButton(mounted);
        expect(mounted.getByText(SEARCH_LABELS.emptyPromptTitle)).toBeTruthy();

        // Modified Enter (Shift+Enter) and IME composing Enter must not trigger browse-all.
        fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
        fireEvent.keyDown(input, { isComposing: true, key: "Enter" });
        expect(mounted.getByText(SEARCH_LABELS.emptyPromptTitle)).toBeTruthy();

        // Pressing Enter on the empty box returns all visible folders & documents (excluding Trash).
        expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
        await waitFor(() => {
          expect(queryDocumentRow(mounted, "doc-roadmap")).not.toBeNull();
          expect(queryDocumentRow(mounted, "doc-work")).not.toBeNull();
          expect(queryDocumentRow(mounted, "doc-sub")).not.toBeNull();
          expect(queryContainerRow(mounted, "folder-root")).not.toBeNull();
          expect(queryContainerRow(mounted, "folder-work")).not.toBeNull();
          expect(queryContainerRow(mounted, "folder-work-sub")).not.toBeNull();
        });
        expect(queryDocumentRow(mounted, "doc-trash")).toBeNull();
        expect(queryContainerRow(mounted, "folder-trash")).toBeNull();
        expect(mounted.getByText("6 matches")).toBeTruthy();
        expect(mounted.container.querySelectorAll("mark").length).toBe(0);

        // Toggling "Include Trash" includes Trash and trashed documents.
        fireEvent.click(
          mounted.getByLabelText(SEARCH_LABELS.includeTrashLabel),
        );
        await waitFor(() => {
          expect(queryDocumentRow(mounted, "doc-trash")).not.toBeNull();
          expect(queryContainerRow(mounted, "folder-trash")).not.toBeNull();
        });
        expect(mounted.getByText("8 matches")).toBeTruthy();

        // Unchecking "Include Trash" excludes them again.
        fireEvent.click(
          mounted.getByLabelText(SEARCH_LABELS.includeTrashLabel),
        );
        await waitFor(() => {
          expect(queryDocumentRow(mounted, "doc-trash")).toBeNull();
          expect(queryContainerRow(mounted, "folder-trash")).toBeNull();
        });

        // Switching to Current folder (Home) excludes Home itself and Trash, includes descendants.
        fireEvent.click(currentFolderBtn);
        await waitFor(() => {
          expect(queryContainerRow(mounted, "folder-root")).toBeNull();
          expect(queryContainerRow(mounted, "folder-work")).not.toBeNull();
          expect(queryDocumentRow(mounted, "doc-roadmap")).not.toBeNull();
          expect(queryDocumentRow(mounted, "doc-work")).not.toBeNull();
          expect(queryDocumentRow(mounted, "doc-sub")).not.toBeNull();
        });

        // Unchecking "Include subfolders" limits to direct children of Home.
        fireEvent.click(
          mounted.getByLabelText(SEARCH_LABELS.includeSubfoldersLabel),
        );
        await waitFor(() => {
          expect(queryDocumentRow(mounted, "doc-roadmap")).not.toBeNull();
          expect(queryContainerRow(mounted, "folder-work")).not.toBeNull();
          expect(queryDocumentRow(mounted, "doc-work")).toBeNull();
          expect(queryDocumentRow(mounted, "doc-sub")).toBeNull();
          expect(queryContainerRow(mounted, "folder-work-sub")).toBeNull();
        });

        // Narrowing Document type to "Folder" shows only the direct child folder.
        selectPortalTypeFilterOption(mounted, SEARCH_LABELS.folderTypeLabel);
        await waitFor(() => {
          expect(queryContainerRow(mounted, "folder-work")).not.toBeNull();
          expect(queryDocumentRow(mounted, "doc-roadmap")).toBeNull();
        });
        expect(mounted.getByText("1 match")).toBeTruthy();

        // Switching back to All folders + All types and typing filters smoothly without empty prompt flash.
        fireEvent.click(
          mounted.getByRole("button", { name: SEARCH_LABELS.globalScope }),
        );
        selectPortalTypeFilterOption(
          mounted,
          SEARCH_LABELS.allDocumentTypesOption,
        );
        await waitForDocumentRow(mounted, "doc-roadmap");

        fireEvent.change(input, { target: { value: "Nested Spec" } });
        expect(mounted.queryByText(SEARCH_LABELS.emptyPromptTitle)).toBeNull();
        fireEvent.keyDown(input, { key: "Enter" });
        await waitFor(() => {
          expect(queryDocumentRow(mounted, "doc-sub")).not.toBeNull();
          expect(queryDocumentRow(mounted, "doc-roadmap")).toBeNull();
        });

        // Clicking Clear button returns to the empty prompt and focuses the input.
        fireEvent.click(
          mounted.getByRole("button", { name: SEARCH_LABELS.clearQueryAction }),
        );
        expect(input.value).toBe("");
        expect(mounted.getByText(SEARCH_LABELS.emptyPromptTitle)).toBeTruthy();
        expect(loggedErrors).toEqual([]);
      },
      {
        includeRoadmapDoc: true,
        userSystemContainers: [
          {
            icon: "theme:trash",
            kind: "trash",
            name: "Trash",
            provisionedAtOrganizationCreation: true,
            systemSlot: trashSlot,
          },
        ],
      },
    );
  });

  test("supports Escape, Clear button, and routed Back restoration after empty-query Enter submission", async () => {
    await withRoutedSearchShell(
      "search-empty-enter-restore",
      spies,
      async ({ engineClient, view }) => {
        const input = view.getByRole("searchbox") as HTMLInputElement;

        // Press Enter on empty box to list all items.
        fireEvent.keyDown(input, { key: "Enter" });
        await waitFor(() => {
          expect(queryDocumentRow(view, "doc-roadmap")).not.toBeNull();
          expect(queryDocumentRow(view, "doc-budget")).not.toBeNull();
        });

        // ArrowDown focuses first result; Escape from result clears browse-all and focuses search box.
        input.focus();
        expect(fireEvent.keyDown(input, { key: "ArrowDown" })).toBe(false);
        const focusedResult = document.activeElement as HTMLElement;
        expect(focusedResult).not.toBe(input);
        expect(fireEvent.keyDown(focusedResult, { key: "Escape" })).toBe(false);
        expect(document.activeElement).toBe(input);
        expect(view.getByText(SEARCH_LABELS.emptyPromptTitle)).toBeTruthy();

        // Re-submit on whitespace-only query normalizes input to "" and lists all results.
        fireEvent.change(input, { target: { value: "   " } });
        fireEvent.keyDown(input, { key: "Enter" });
        expect(input.value).toBe("");
        await waitForDocumentRow(view, "doc-roadmap");

        // Clear button is shown for browse-all and clears back to prompt.
        fireEvent.click(
          view.getByRole("button", { name: SEARCH_LABELS.clearQueryAction }),
        );
        expect(view.getByText(SEARCH_LABELS.emptyPromptTitle)).toBeTruthy();

        // Re-submit, scroll, drill into a document, and go Back: restores browse-all on frame 0 and refreshes.
        fireEvent.keyDown(input, { key: "Enter" });
        await waitForDocumentRow(view, "doc-roadmap");
        setResultScrollTop(view, 140);

        await openDocumentAndWaitForExplorerRoute(
          view,
          "doc-roadmap",
          "containers/folder-root/documents/doc-roadmap",
        );

        await seedSearchNote(engineClient, {
          containerId: "folder-root",
          id: "doc-new-while-away",
          text: "Added Note\nCreated while away",
          title: "Added Note",
        });

        clickHistoryButton(view, "Back");
        expect(view.queryByText(SEARCH_LABELS.emptyPromptTitle)).toBeNull();
        expect(queryDocumentRow(view, "doc-roadmap")).not.toBeNull();
        expect(readResultScrollTop(view)).toBe(140);

        await waitForDocumentRow(view, "doc-new-while-away");
      },
    );
  });
});
