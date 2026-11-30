import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { createRef } from "react";
import { ExplorerTargetSelect } from "./ExplorerTargetSelect";

afterEach(() => cleanup());

const targetOptions = [
  { id: "archive-container", icon: null, label: "Archive" },
  { id: "trash-container", icon: "theme:trash", label: "Trash" },
];

test("explorer target select renders folder icons in the trigger and dropdown", () => {
  const changes: string[] = [];
  const selectRef = createRef<HTMLButtonElement>();
  const view = render(
    <ExplorerTargetSelect
      ariaLabel="Destination container"
      disabled={false}
      onChange={(value) => changes.push(value)}
      options={targetOptions}
      selectRef={selectRef}
      value="archive-container"
    />,
  );

  const trigger = view.getByRole("combobox", {
    name: "Destination container",
  });
  if (!(trigger instanceof HTMLButtonElement)) {
    throw new Error("Expected destination trigger button.");
  }
  expect(selectRef.current).toBe(trigger);
  expect(
    trigger
      .querySelector(".mini-app-select-menu-icon")
      ?.getAttribute("data-icon"),
  ).toBe("folder");

  fireEvent.click(trigger);

  const trashOption = view.getByRole("option", { name: "Trash" });
  expect(trashOption.getAttribute("tabindex")).toBe("-1");
  expect(
    trashOption
      .querySelector(".mini-app-select-menu-icon")
      ?.getAttribute("data-container-icon"),
  ).toBe("theme:trash");
  expect(
    trashOption
      .querySelector(".mini-app-select-menu-icon")
      ?.getAttribute("data-icon"),
  ).toBe("theme:trash");

  fireEvent.click(trashOption);

  expect(changes).toEqual(["trash-container"]);
  expect(view.queryByRole("listbox")).toBeNull();
});

test("explorer target select scrolls keyboard-highlighted options into view", () => {
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
  const scrollCalls: Array<boolean | ScrollIntoViewOptions | undefined> = [];
  HTMLElement.prototype.scrollIntoView = (
    options?: boolean | ScrollIntoViewOptions,
  ) => {
    scrollCalls.push(options);
  };

  try {
    const view = render(
      <ExplorerTargetSelect
        ariaLabel="Destination container"
        disabled={false}
        onChange={() => undefined}
        options={targetOptions}
        selectRef={createRef<HTMLButtonElement>()}
        value="archive-container"
      />,
    );

    const trigger = view.getByRole("combobox", {
      name: "Destination container",
    });
    fireEvent.click(trigger);

    scrollCalls.length = 0;
    fireEvent.keyDown(trigger, { key: "ArrowDown" });

    expect(scrollCalls).toContainEqual({ block: "nearest" });
  } finally {
    HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
  }
});

test("explorer target select focuses the folder typeahead input and filters destinations", () => {
  const changes: string[] = [];
  const view = render(
    <ExplorerTargetSelect
      ariaLabel="Destination container"
      disabled={false}
      onChange={(value) => changes.push(value)}
      options={[
        ...targetOptions,
        {
          icon: "folder",
          id: "taxes-container",
          label: "Finance / Taxes",
        },
      ]}
      selectRef={createRef<HTMLButtonElement>()}
      value="archive-container"
    />,
  );

  const trigger = view.getByRole("combobox", {
    name: "Destination container",
  });
  fireEvent.click(trigger);

  const filterInput = view.getByRole("textbox", { name: "Search folders…" });
  expect(document.activeElement).toBe(filterInput);

  fireEvent.change(filterInput, { target: { value: "finance" } });
  expect(
    view
      .getAllByRole("option")
      .map((option) => option.getAttribute("data-value")),
  ).toEqual(["taxes-container"]);

  fireEvent.keyDown(filterInput, { key: "Enter" });
  expect(changes).toEqual(["taxes-container"]);
  expect(view.queryByRole("listbox")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});
