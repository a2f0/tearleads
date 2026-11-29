import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import {
  BundledIconPicker,
  type BundledIconPickerLabels,
} from "./BundledIconPicker";
import { AddressBookIcon, FolderIcon, NoteIcon } from "./themedIcons";

afterEach(cleanup);

const TEST_LABELS: BundledIconPickerLabels = {
  avatarPrecedenceNotice: "Avatar takes precedence over this icon.",
  defaultBadge: "Default",
  emptySearch: "No matching icons.",
  formatIconCount: (filtered, total) =>
    filtered === total ? `${total} icons` : `${filtered} of ${total} icons`,
  gridLabel: "Bundled icons",
  loadCatalogFailure: "Failed to load icon catalog.",
  loadingCatalog: "Loading icons...",
  readOnlyNotice: "Icon is read-only.",
  resetAction: "Use Default",
  retryAction: "Retry",
  savingStatus: "Saving icon...",
  searchLabel: "Search icons",
  searchPlaceholder: "Search icons...",
  updateFailure: "Failed to update icon.",
};

describe("BundledIconPicker", () => {
  test("searches the active pack's catalog, stores a namespaced id, and resets to default", async () => {
    const selected: Array<string | null> = [];
    const view = render(
      <BundledIconPicker
        canEdit
        defaultIcon={FolderIcon}
        labels={TEST_LABELS}
        onSelectIcon={async (icon) => {
          selected.push(icon);
          return true;
        }}
        selectedIcon={null}
        subjectKey="folder-1"
      />,
    );

    const search = await view.findByRole("searchbox", { name: "Search icons" });
    expect(
      view.container.querySelector(".bundled-icon-picker-current-name")
        ?.textContent,
    ).toBe("Folder");
    expect(view.getByText("Default")).toBeTruthy();
    expect(
      (view.getByRole("button", { name: "Use Default" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    fireEvent.change(search, { target: { value: "rocket launch" } });

    const rocketButton = await view.findByRole("button", {
      name: "Rocket Launch",
    });
    fireEvent.click(rocketButton);

    await waitFor(() => {
      expect(selected).toEqual(["phosphor:rocket-launch"]);
    });
    expect(
      view.container.querySelector(".bundled-icon-picker-current-name")
        ?.textContent,
    ).toBe("Rocket Launch");
    expect(view.queryByText("Default")).toBeNull();

    const resetButton = view.getByRole("button", {
      name: "Use Default",
    }) as HTMLButtonElement;
    expect(resetButton.disabled).toBe(false);
    fireEvent.click(resetButton);

    await waitFor(() => {
      expect(selected).toEqual(["phosphor:rocket-launch", null]);
    });
  });

  test("re-attaches ResizeObserver when clearing an empty search remounts the viewport", async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    const observedElements: Element[] = [];
    let disconnectCount = 0;
    globalThis.ResizeObserver = class MockResizeObserver {
      observe(target: Element) {
        observedElements.push(target);
      }
      unobserve() {}
      disconnect() {
        disconnectCount += 1;
      }
    } as unknown as typeof ResizeObserver;

    try {
      const view = render(
        <BundledIconPicker
          canEdit
          defaultIcon={FolderIcon}
          labels={TEST_LABELS}
          onSelectIcon={async () => true}
          selectedIcon={null}
          subjectKey="folder-resize"
        />,
      );

      const search = await view.findByRole("searchbox", {
        name: "Search icons",
      });
      await waitFor(() => expect(observedElements).toHaveLength(1));
      const firstViewport = observedElements[0];

      // Empty search unmounts the viewport and disconnects the observer.
      fireEvent.change(search, { target: { value: "zzzz-no-such-icon" } });
      expect(view.getByText("No matching icons.")).toBeTruthy();
      expect(disconnectCount).toBeGreaterThanOrEqual(1);

      // Clearing search remounts a new viewport element and re-observes it.
      fireEvent.change(search, { target: { value: "" } });
      await waitFor(() => expect(observedElements).toHaveLength(2));
      expect(observedElements[1]).not.toBe(firstViewport);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  test("shows avatar precedence notice and read-only view when editing is disabled", () => {
    const view = render(
      <BundledIconPicker
        canEdit={false}
        defaultIcon={AddressBookIcon}
        hasAvatar
        labels={TEST_LABELS}
        onSelectIcon={async () => false}
        selectedIcon="phosphor:star"
        subjectKey="contact-1"
      />,
    );

    expect(view.getByText("Star")).toBeTruthy();
    expect(
      view.getByText("Avatar takes precedence over this icon."),
    ).toBeTruthy();
    expect(view.getByText("Icon is read-only.")).toBeTruthy();
    expect(view.queryByRole("searchbox")).toBeNull();
    expect(view.queryByRole("button", { name: "Use Default" })).toBeNull();
  });

  test("reverts to the stored icon and surfaces an error when saving fails", async () => {
    const view = render(
      <BundledIconPicker
        canEdit
        defaultIcon={NoteIcon}
        labels={TEST_LABELS}
        onSelectIcon={async () => false}
        selectedIcon={null}
        subjectKey="note-1"
      />,
    );

    const search = await view.findByRole("searchbox", { name: "Search icons" });
    fireEvent.change(search, { target: { value: "rocket launch" } });
    fireEvent.click(await view.findByRole("button", { name: "Rocket Launch" }));

    expect(await view.findByRole("alert")).toBeTruthy();
    expect(view.getByText("Failed to update icon.")).toBeTruthy();
    expect(
      view.container.querySelector(".bundled-icon-picker-current-name")
        ?.textContent,
    ).toBe("Note");
  });

  test("shows an icon no installed pack draws with the default glyph, and lets Use Default clear it", async () => {
    const selected: Array<string | null> = [];
    const view = render(
      <BundledIconPicker
        canEdit
        defaultIcon={NoteIcon}
        labels={TEST_LABELS}
        onSelectIcon={async (icon) => {
          selected.push(icon);
          return true;
        }}
        selectedIcon="lucide:sparkles"
        subjectKey="note-other-pack"
      />,
    );

    await view.findByRole("searchbox", { name: "Search icons" });
    expect(
      view.container.querySelector(".bundled-icon-picker-current-name")
        ?.textContent,
    ).toBe("Sparkles");
    expect(view.queryByText("Default")).toBeNull();
    const resetButton = view.getByRole("button", {
      name: "Use Default",
    }) as HTMLButtonElement;
    expect(resetButton.disabled).toBe(false);
    fireEvent.click(resetButton);

    await waitFor(() => {
      expect(selected).toEqual([null]);
    });
  });
});
