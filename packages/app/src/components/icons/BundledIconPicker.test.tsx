import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import {
  BundledIconPicker,
  type BundledIconPickerLabels,
} from "./BundledIconPicker";

afterEach(cleanup);

const TEST_LABELS: BundledIconPickerLabels = {
  avatarPrecedenceNotice: "Avatar takes precedence over this icon.",
  defaultBadge: "Default",
  emptySearch: "No matching icons.",
  gridLabel: "Bundled icons",
  readOnlyNotice: "Icon is read-only.",
  resetAction: "Use Default",
  savingStatus: "Saving icon...",
  searchLabel: "Search icons",
  searchPlaceholder: "Search icons...",
  updateFailure: "Failed to update icon.",
};

describe("BundledIconPicker", () => {
  test("searches the full bundled catalog, selects an icon, and resets to default", async () => {
    const selected: string[] = [];
    const view = render(
      <BundledIconPicker
        canEdit
        defaultSlug="folder"
        labels={TEST_LABELS}
        onSelectSlug={async (slug) => {
          selected.push(slug);
          return true;
        }}
        selectedSlug="folder"
        subjectKey="folder-1"
      />,
    );

    expect(view.getByText("Folder")).toBeTruthy();
    expect(view.getByText("Default")).toBeTruthy();
    expect(
      (view.getByRole("button", { name: "Use Default" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    const search = view.getByRole("searchbox", { name: "Search icons" });
    fireEvent.change(search, { target: { value: "rocket launch" } });

    const rocketButton = await view.findByRole("button", {
      name: "Rocket Launch",
    });
    fireEvent.click(rocketButton);

    await waitFor(() => {
      expect(selected).toEqual(["rocket-launch"]);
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
      expect(selected).toEqual(["rocket-launch", "folder"]);
    });
  });

  test("shows avatar precedence notice and read-only view when editing is disabled", () => {
    const view = render(
      <BundledIconPicker
        canEdit={false}
        defaultSlug="address-book"
        hasAvatar
        labels={TEST_LABELS}
        onSelectSlug={async () => false}
        selectedSlug="star"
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
        defaultSlug="note"
        labels={TEST_LABELS}
        onSelectSlug={async () => false}
        selectedSlug="note"
        subjectKey="note-1"
      />,
    );

    const search = view.getByRole("searchbox", { name: "Search icons" });
    fireEvent.change(search, { target: { value: "rocket launch" } });
    fireEvent.click(await view.findByRole("button", { name: "Rocket Launch" }));

    expect(await view.findByRole("alert")).toBeTruthy();
    expect(view.getByText("Failed to update icon.")).toBeTruthy();
    expect(view.getByText("Note")).toBeTruthy();
  });
});
