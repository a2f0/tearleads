import { afterEach, describe, expect, test } from "bun:test";
import { defaultContainerContentsPersistence } from "@tearleads/client-sdk";
import type { ExecSql } from "@tearleads/client-sdk/sqlite";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import { WindowStateProvider } from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { AppNavigationTestProvider } from "../../../test/helpers/appNavigationTestProvider";
import { createMiniApps } from "../../../test/helpers/miniAppBusFixtures";
import { createRealSearchSdkFixture } from "../../../test/helpers/realSearchSdkFixture";
import {
  clickHistoryButton,
  createSearchShellFixture,
  installBrowserHistoryHarness,
  renderRoutedSearchShell,
  seedSearchNote,
} from "../../../test/helpers/searchHistoryRestoreTestUtils";
import { MiniAppBusProvider } from "../shared/bus/bus";
import { SEARCH_LABELS } from "./labels";
import { Search } from "./Search";

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
  window.history.replaceState(null, "", "/");
});

function renderStandaloneSearch() {
  const happyDomWindow = window as typeof window & {
    happyDOM?: { setURL: (url: string) => void };
  };
  happyDomWindow.happyDOM?.setURL("http://localhost/app/search");
  window.history.replaceState(null, "", "/app/search");
  const miniApps = createMiniApps(() => null);
  return render(
    <WindowStateProvider>
      <AppNavigationTestProvider launcher={{ apps: miniApps }} mode="routed">
        <MiniAppBusProvider>
          <Search />
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );
}

function queryDocumentRow(
  view: { readonly container: HTMLElement },
  id: string,
): Element | null {
  return view.container.querySelector(`[data-document-local-id="${id}"]`);
}

function queryContainerRow(
  view: { readonly container: HTMLElement },
  id: string,
): Element | null {
  return view.container.querySelector(`[data-container-id="${id}"]`);
}

describe("Search mini-app empty-query Enter submission", () => {
  test("pressing Enter on an empty search box returns all results respecting All folders, Trash, Current folder, subfolder, and type filters", async () => {
    const trashSlot = deriveOrganizationTrashSystemSlot("org-1");
    const fixture = await createRealSearchSdkFixture(
      "search-empty-enter-filters",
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
    activeSpies.push(...fixture.spies);
    let view: ReturnType<typeof render> | null = null;
    try {
      const execSql = fixture.database.execSql as ExecSql;
      await defaultContainerContentsPersistence.saveContainer(
        execSql,
        {
          effectiveAccessLevel: "admin",
          icon: null,
          id: "folder-work",
          metadataDocumentId: null,
          name: "Work",
          organizationId: "org-1",
          parentId: "folder-root",
          systemSlot: null,
        },
        null,
        { localUpdatedAt: "2026-01-02T00:00:00.000Z" },
      );
      await defaultContainerContentsPersistence.saveContainer(
        execSql,
        {
          effectiveAccessLevel: "admin",
          icon: null,
          id: "folder-work-sub",
          metadataDocumentId: null,
          name: "Specs",
          organizationId: "org-1",
          parentId: "folder-work",
          systemSlot: null,
        },
        null,
        { localUpdatedAt: "2026-01-03T00:00:00.000Z" },
      );
      await defaultContainerContentsPersistence.saveContainer(
        execSql,
        {
          effectiveAccessLevel: "admin",
          icon: "theme:trash",
          id: "folder-trash",
          metadataDocumentId: null,
          name: "Trash",
          organizationId: "org-1",
          parentId: "folder-root",
          systemSlot: trashSlot,
        },
        null,
        { localUpdatedAt: "2026-01-04T00:00:00.000Z" },
      );
      await seedSearchNote(execSql, {
        containerId: "folder-work",
        id: "doc-work",
        text: "Work Plan\nQ4 deliverables",
        title: "Work Plan",
      });
      await seedSearchNote(execSql, {
        containerId: "folder-work-sub",
        id: "doc-sub",
        text: "Nested Spec\nArchitecture notes",
        title: "Nested Spec",
      });
      await seedSearchNote(execSql, {
        containerId: "folder-trash",
        id: "doc-trash",
        text: "Old Draft\nDiscarded draft",
        title: "Old Draft",
      });
      await fixture.sdk.deviceFirst
        .open()
        .containerStore.refreshLocalContainers();

      const mounted = renderStandaloneSearch();
      view = mounted;
      const input = mounted.getByRole("searchbox") as HTMLInputElement;

      // Wait for containerStore hydration so Trash and folder scope are ready.
      const currentFolderBtn = await waitFor(() => {
        const button = mounted.getByRole("button", {
          name: /Current folder/,
        }) as HTMLButtonElement;
        expect(button.disabled).toBe(false);
        return button;
      });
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
      fireEvent.click(mounted.getByLabelText(SEARCH_LABELS.includeTrashLabel));
      await waitFor(() => {
        expect(queryDocumentRow(mounted, "doc-trash")).not.toBeNull();
        expect(queryContainerRow(mounted, "folder-trash")).not.toBeNull();
      });
      expect(mounted.getByText("8 matches")).toBeTruthy();

      // Unchecking "Include Trash" excludes them again.
      fireEvent.click(mounted.getByLabelText(SEARCH_LABELS.includeTrashLabel));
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
      fireEvent.click(
        mounted.getByRole("combobox", {
          name: SEARCH_LABELS.documentTypeFilterLabel,
        }),
      );
      const folderOption = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>(
          '.mini-app-select-menu-popover--portal [role="option"], .mini-app-select-menu-popover--portal button',
        ),
      ).find(
        (button) =>
          button.textContent?.trim() === SEARCH_LABELS.folderTypeLabel,
      );
      if (!folderOption) {
        throw new Error("Expected Folder option in type menu.");
      }
      fireEvent.click(folderOption);
      await waitFor(() => {
        expect(queryContainerRow(mounted, "folder-work")).not.toBeNull();
        expect(queryDocumentRow(mounted, "doc-roadmap")).toBeNull();
      });
      expect(mounted.getByText("1 match")).toBeTruthy();

      // Switching back to All folders + All types and typing filters smoothly without empty prompt flash.
      fireEvent.click(
        mounted.getByRole("button", { name: SEARCH_LABELS.globalScope }),
      );
      fireEvent.click(
        mounted.getByRole("combobox", {
          name: SEARCH_LABELS.documentTypeFilterLabel,
        }),
      );
      const allTypesOption = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>(
          '.mini-app-select-menu-popover--portal [role="option"], .mini-app-select-menu-popover--portal button',
        ),
      ).find(
        (button) =>
          button.textContent?.trim() === SEARCH_LABELS.allDocumentTypesOption,
      );
      if (!allTypesOption) {
        throw new Error("Expected All types option in type menu.");
      }
      fireEvent.click(allTypesOption);
      await waitFor(() => {
        expect(queryDocumentRow(mounted, "doc-roadmap")).not.toBeNull();
      });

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
      expect(fixture.loggedErrors).toEqual([]);
    } finally {
      view?.unmount();
      fixture.sdk.dispose();
      fixture.database.close();
    }
  });

  test("supports Escape, Clear button, and routed Back restoration after empty-query Enter submission", async () => {
    const history = installBrowserHistoryHarness("/app/search");
    const { database, execSql, sdk } = await createSearchShellFixture(
      "search-empty-enter-restore",
      activeSpies,
    );
    let view: ReturnType<typeof renderRoutedSearchShell> | null = null;
    try {
      const mounted = renderRoutedSearchShell();
      view = mounted;
      const input = mounted.getByRole("searchbox") as HTMLInputElement;

      // Press Enter on empty box to list all items.
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => {
        expect(queryDocumentRow(mounted, "doc-roadmap")).not.toBeNull();
        expect(queryDocumentRow(mounted, "doc-budget")).not.toBeNull();
      });

      // ArrowDown focuses first result; Escape from result clears browse-all and focuses search box.
      input.focus();
      expect(fireEvent.keyDown(input, { key: "ArrowDown" })).toBe(false);
      const focusedResult = document.activeElement as HTMLElement;
      expect(focusedResult).not.toBe(input);
      expect(fireEvent.keyDown(focusedResult, { key: "Escape" })).toBe(false);
      expect(document.activeElement).toBe(input);
      expect(mounted.getByText(SEARCH_LABELS.emptyPromptTitle)).toBeTruthy();

      // Re-submit on whitespace-only query normalizes input to "" and lists all results.
      fireEvent.change(input, { target: { value: "   " } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(input.value).toBe("");
      await waitFor(() => {
        expect(queryDocumentRow(mounted, "doc-roadmap")).not.toBeNull();
      });

      // Clear button is shown for browse-all and clears back to prompt.
      fireEvent.click(
        mounted.getByRole("button", { name: SEARCH_LABELS.clearQueryAction }),
      );
      expect(mounted.getByText(SEARCH_LABELS.emptyPromptTitle)).toBeTruthy();

      // Re-submit, scroll, drill into a document, and go Back: restores browse-all on frame 0 and refreshes.
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => {
        expect(queryDocumentRow(mounted, "doc-roadmap")).not.toBeNull();
      });
      const frame = mounted.container.querySelector<HTMLDivElement>(
        ".search-item-table-wrap",
      );
      expect(frame).not.toBeNull();
      if (frame) {
        frame.scrollTop = 140;
        fireEvent.scroll(frame);
      }

      fireEvent.click(queryDocumentRow(mounted, "doc-roadmap") as Element);
      await waitFor(() => {
        expect(mounted.getByTestId("explorer-route").textContent).toBe(
          "containers/folder-root/documents/doc-roadmap",
        );
      });

      await seedSearchNote(execSql, {
        containerId: "folder-root",
        id: "doc-new-while-away",
        text: "Added Note\nCreated while away",
        title: "Added Note",
      });

      clickHistoryButton(mounted, "Back");
      expect(mounted.queryByText(SEARCH_LABELS.emptyPromptTitle)).toBeNull();
      expect(queryDocumentRow(mounted, "doc-roadmap")).not.toBeNull();
      expect(
        mounted.container.querySelector<HTMLDivElement>(
          ".search-item-table-wrap",
        )?.scrollTop,
      ).toBe(140);

      await waitFor(() => {
        expect(queryDocumentRow(mounted, "doc-new-while-away")).not.toBeNull();
      });
    } finally {
      view?.unmount();
      sdk.dispose();
      database.close();
      history.restore();
    }
  });
});
