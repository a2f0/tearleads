import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import {
  clickHistoryButton,
  createSearchShellFixture,
  installBrowserHistoryHarness,
  renderRoutedSearchShell,
  seedSearchNote,
} from "../../../test/helpers/searchHistoryRestoreTestUtils";
import { SEARCH_LABELS } from "./labels";

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
});

function readSearchBoxValue(
  view: ReturnType<typeof renderRoutedSearchShell>,
): string {
  return (view.getByRole("searchbox") as HTMLInputElement).value;
}

describe("Search routed Back/Forward restoration", () => {
  test("restores query, scope, filters, sort, and scroll position when drilling into a document and going Back", async () => {
    const history = installBrowserHistoryHarness("/app/search");
    const { database, sdk } = await createSearchShellFixture(
      "search-restore-core",
      activeSpies,
    );
    let view: ReturnType<typeof renderRoutedSearchShell> | null = null;
    try {
      const mounted = renderRoutedSearchShell();
      view = mounted;

      // Wait for containerStore hydration so Current folder scope is enabled.
      const currentFolderBtn = await waitFor(() => {
        const button = mounted.getByRole("button", {
          name: /Current folder/,
        }) as HTMLButtonElement;
        expect(button.disabled).toBe(false);
        return button;
      });

      fireEvent.click(currentFolderBtn);
      fireEvent.click(
        mounted.getByLabelText(SEARCH_LABELS.includeSubfoldersLabel),
      );
      fireEvent.click(
        mounted.getByRole("combobox", {
          name: SEARCH_LABELS.documentTypeFilterLabel,
        }),
      );
      fireEvent.click(mounted.getByRole("option", { name: "Note" }));
      fireEvent.change(mounted.getByRole("searchbox"), {
        target: { value: "Roadmap" },
      });

      await waitFor(() => {
        expect(
          mounted.container.querySelector(
            '[data-document-local-id="doc-roadmap"]',
          ),
        ).not.toBeNull();
      });

      fireEvent.click(
        mounted.getByRole("button", { name: SEARCH_LABELS.nameColumn }),
      );
      expect(
        mounted
          .getByRole("columnheader", { name: SEARCH_LABELS.nameColumn })
          .getAttribute("aria-sort"),
      ).toBe("ascending");
      const frame = mounted.container.querySelector<HTMLDivElement>(
        ".search-item-table-wrap",
      );
      expect(frame).not.toBeNull();
      if (frame) {
        frame.scrollTop = 180;
        fireEvent.scroll(frame);
      }

      // Plaintext query must never appear in the browser URL.
      expect(window.location.pathname).toBe(
        "/app/search/containers/folder-root",
      );
      expect(window.location.href).not.toContain("Roadmap");

      fireEvent.click(
        mounted.container.querySelector(
          '[data-document-local-id="doc-roadmap"]',
        ) as Element,
      );
      await waitFor(() => {
        expect(mounted.getByTestId("explorer-route").textContent).toBe(
          "containers/folder-root/documents/doc-roadmap",
        );
      });
      expect(mounted.queryByRole("searchbox")).toBeNull();

      clickHistoryButton(mounted, "Back");
      await waitFor(() => {
        expect(mounted.queryByRole("searchbox")).not.toBeNull();
      });
      expect(readSearchBoxValue(mounted)).toBe("Roadmap");
      expect(
        (
          mounted.getByLabelText(
            SEARCH_LABELS.includeSubfoldersLabel,
          ) as HTMLInputElement
        ).checked,
      ).toBe(false);
      expect(
        mounted.getByRole("combobox", {
          name: SEARCH_LABELS.documentTypeFilterLabel,
        }).textContent,
      ).toContain("Note");
      expect(
        mounted
          .getByRole("columnheader", { name: SEARCH_LABELS.nameColumn })
          .getAttribute("aria-sort"),
      ).toBe("ascending");
      expect(
        mounted.container.querySelector(
          '[data-document-local-id="doc-roadmap"]',
        ),
      ).not.toBeNull();
      expect(
        mounted.container.querySelector<HTMLDivElement>(
          ".search-item-table-wrap",
        )?.scrollTop,
      ).toBe(180);
    } finally {
      view?.unmount();
      sdk.dispose();
      database.close();
      history.restore();
    }
  });

  test("handles multi-hop Back, Back -> Forward -> Back, and independent fresh Explorer folder searches", async () => {
    const history = installBrowserHistoryHarness("/app/search");
    const { database, sdk } = await createSearchShellFixture(
      "search-restore-multihop",
      activeSpies,
    );
    let view: ReturnType<typeof renderRoutedSearchShell> | null = null;
    try {
      const mounted = renderRoutedSearchShell();
      view = mounted;

      fireEvent.change(mounted.getByRole("searchbox"), {
        target: { value: "994411" },
      });
      await waitFor(() => {
        expect(
          mounted.container.querySelector(
            '[data-document-local-id="doc-roadmap"]',
          ),
        ).not.toBeNull();
      });
      fireEvent.click(
        mounted.container.querySelector(
          '[data-document-local-id="doc-roadmap"]',
        ) as Element,
      );
      await waitFor(() => {
        expect(mounted.getByTestId("explorer-route").textContent).toBe(
          "containers/folder-root/documents/doc-roadmap",
        );
      });
      fireEvent.click(mounted.getByRole("button", { name: "Open Info" }));
      expect(mounted.getByTestId("explorer-route").textContent).toBe(
        "containers/folder-root/documents/doc-roadmap/info",
      );

      // Multi-hop Back: Info -> Document -> Search ("994411").
      clickHistoryButton(mounted, "Back");
      await waitFor(() => {
        expect(mounted.getByTestId("explorer-route").textContent).toBe(
          "containers/folder-root/documents/doc-roadmap",
        );
      });
      clickHistoryButton(mounted, "Back");
      await waitFor(() => {
        expect(readSearchBoxValue(mounted)).toBe("994411");
      });

      // Forward -> Back again still restores "994411" (not one-shot).
      clickHistoryButton(mounted, "Forward");
      await waitFor(() => {
        expect(mounted.getByTestId("explorer-route").textContent).toBe(
          "containers/folder-root/documents/doc-roadmap",
        );
      });
      clickHistoryButton(mounted, "Back");
      await waitFor(() => {
        expect(readSearchBoxValue(mounted)).toBe("994411");
      });

      // Forward to Explorer -> fresh folder Search via bus starts clean.
      clickHistoryButton(mounted, "Forward");
      await waitFor(() => {
        expect(mounted.getByTestId("explorer-route").textContent).toBe(
          "containers/folder-root/documents/doc-roadmap",
        );
      });
      fireEvent.click(
        mounted.getByRole("button", { name: "Search Work Folder" }),
      );
      await waitFor(() => {
        expect(mounted.queryByRole("searchbox")).not.toBeNull();
      });
      expect(readSearchBoxValue(mounted)).toBe("");

      // Search "Budget" in Work, drill into doc-budget, then walk Back.
      fireEvent.change(mounted.getByRole("searchbox"), {
        target: { value: "Budget" },
      });
      await waitFor(() => {
        expect(
          mounted.container.querySelector(
            '[data-document-local-id="doc-budget"]',
          ),
        ).not.toBeNull();
      });
      fireEvent.click(
        mounted.container.querySelector(
          '[data-document-local-id="doc-budget"]',
        ) as Element,
      );
      await waitFor(() => {
        expect(mounted.getByTestId("explorer-route").textContent).toBe(
          "containers/folder-work/documents/doc-budget",
        );
      });

      clickHistoryButton(mounted, "Back");
      await waitFor(() => {
        expect(readSearchBoxValue(mounted)).toBe("Budget");
      });
      clickHistoryButton(mounted, "Back");
      await waitFor(() => {
        expect(mounted.getByTestId("explorer-route").textContent).toBe(
          "containers/folder-root/documents/doc-roadmap",
        );
      });
      clickHistoryButton(mounted, "Back");
      await waitFor(() => {
        expect(readSearchBoxValue(mounted)).toBe("994411");
      });
    } finally {
      view?.unmount();
      sdk.dispose();
      database.close();
      history.restore();
    }
  });

  test("restores Search after Open containing folder and drops cache on DomainScope rotation", async () => {
    const history = installBrowserHistoryHarness("/app/search");
    const { database, rotateDomainScope, sdk } = await createSearchShellFixture(
      "search-restore-folder-and-lock",
      activeSpies,
    );
    let view: ReturnType<typeof renderRoutedSearchShell> | null = null;
    try {
      const mounted = renderRoutedSearchShell();
      view = mounted;

      fireEvent.change(mounted.getByRole("searchbox"), {
        target: { value: "Roadmap" },
      });
      await waitFor(() => {
        expect(
          mounted.container.querySelector(
            '[data-document-local-id="doc-roadmap"]',
          ),
        ).not.toBeNull();
      });
      fireEvent.click(
        mounted.getByRole("button", {
          name: `${SEARCH_LABELS.actionsButtonPrefix} Quarterly Roadmap`,
        }),
      );
      fireEvent.click(
        mounted.getByRole("button", {
          name: SEARCH_LABELS.openContainingFolderAction,
        }),
      );
      await waitFor(() => {
        expect(mounted.getByTestId("explorer-route").textContent).toBe(
          "items/folder-root",
        );
      });
      clickHistoryButton(mounted, "Back");
      await waitFor(() => {
        expect(readSearchBoxValue(mounted)).toBe("Roadmap");
      });

      // Rotate domainScope (keyring lock / identity switch) -> Back starts clean.
      fireEvent.click(
        mounted.container.querySelector(
          '[data-document-local-id="doc-roadmap"]',
        ) as Element,
      );
      await waitFor(() => {
        expect(mounted.getByTestId("explorer-route").textContent).toBe(
          "containers/folder-root/documents/doc-roadmap",
        );
      });
      rotateDomainScope();
      clickHistoryButton(mounted, "Back");
      await waitFor(() => {
        expect(mounted.queryByRole("searchbox")).not.toBeNull();
      });
      expect(readSearchBoxValue(mounted)).toBe("");
    } finally {
      view?.unmount();
      sdk.dispose();
      database.close();
      history.restore();
    }
  });

  test("shows restored rows immediately on Back and refreshes from SQLite for edits made while away", async () => {
    const history = installBrowserHistoryHarness("/app/search");
    const { database, execSql, sdk } = await createSearchShellFixture(
      "search-restore-refresh",
      activeSpies,
    );
    let view: ReturnType<typeof renderRoutedSearchShell> | null = null;
    try {
      const mounted = renderRoutedSearchShell();
      view = mounted;

      fireEvent.change(mounted.getByRole("searchbox"), {
        target: { value: "Roadmap" },
      });
      await waitFor(() => {
        expect(
          mounted.container.querySelector(
            '[data-document-local-id="doc-roadmap"]',
          ),
        ).not.toBeNull();
      });

      fireEvent.click(
        mounted.container.querySelector(
          '[data-document-local-id="doc-roadmap"]',
        ) as Element,
      );
      await waitFor(() => {
        expect(mounted.getByTestId("explorer-route").textContent).toBe(
          "containers/folder-root/documents/doc-roadmap",
        );
      });

      // Simulate adding another matching note while away in Explorer.
      await seedSearchNote(execSql, {
        containerId: "folder-root",
        id: "doc-roadmap-v2",
        text: "Updated Roadmap\nSecond roadmap note",
        title: "Updated Roadmap",
      });
      await sdk.containerContents.ensureDocumentSearchIndex();

      clickHistoryButton(mounted, "Back");
      // Frame 0 already renders the restored result without flashing the empty prompt.
      expect(mounted.queryByText(SEARCH_LABELS.emptyPromptTitle)).toBeNull();
      expect(
        mounted.container.querySelector(
          '[data-document-local-id="doc-roadmap"]',
        ),
      ).not.toBeNull();

      // Background SQLite re-query picks up the newly added matching note.
      await waitFor(() => {
        expect(
          mounted.container.querySelector(
            '[data-document-local-id="doc-roadmap-v2"]',
          ),
        ).not.toBeNull();
      });
    } finally {
      view?.unmount();
      sdk.dispose();
      database.close();
      history.restore();
    }
  });
});
