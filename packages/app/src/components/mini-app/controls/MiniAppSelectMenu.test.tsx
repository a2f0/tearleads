import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MiniAppSelectMenu } from "./MiniAppSelectMenu";
import {
  INITIAL_SELECT_MENU_STATE,
  transitionMiniAppSelectMenuState,
} from "./miniAppSelectMenuMachine";
import {
  filterSelectMenuOptions,
  highlightSelectMenuText,
  parseSelectMenuSearchTerms,
} from "./miniAppSelectMenuSearch";

afterEach(cleanup);

test("a portaled combobox retains its selected highlight and trigger focus", () => {
  const view = render(
    <MiniAppSelectMenu
      ariaLabel="Pick a view"
      onChange={() => {}}
      portaled
      options={[
        { id: "first", label: "First option" },
        { id: "last", label: "Last option" },
      ]}
      value="last"
    />,
  );
  const trigger = view.getByRole("combobox", { name: "Pick a view" });
  trigger.focus();
  fireEvent.click(trigger);
  expect(document.activeElement).toBe(trigger);
  expect(trigger.getAttribute("aria-activedescendant")).toBe(
    view.getByRole("option", { name: "Last option" }).id,
  );
  fireEvent.keyDown(trigger, { key: "ArrowUp" });
  expect(trigger.getAttribute("aria-activedescendant")).toBe(
    view.getByRole("option", { name: "First option" }).id,
  );
  fireEvent.keyDown(trigger, { key: "Escape" });
  expect(view.queryByRole("listbox")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

test("arrow keys move from a highlighted option whose id is empty", () => {
  const view = render(
    <MiniAppSelectMenu
      ariaLabel="Pick a residency"
      onChange={() => {}}
      portaled
      options={[
        { id: "", label: "None" },
        { id: "first", label: "First option" },
        { id: "last", label: "Last option" },
      ]}
      value="last"
    />,
  );
  const trigger = view.getByRole("combobox", { name: "Pick a residency" });
  const highlighted = () =>
    view
      .getAllByRole("option")
      .find(
        (option) => option.id === trigger.getAttribute("aria-activedescendant"),
      )?.textContent;
  fireEvent.click(trigger);

  fireEvent.keyDown(trigger, { key: "Home" });
  expect(highlighted()).toBe("None");
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  expect(highlighted()).toBe("First option");
  fireEvent.keyDown(trigger, { key: "ArrowUp" });
  expect(highlighted()).toBe("None");
  fireEvent.keyDown(trigger, { key: "ArrowUp" });
  expect(highlighted()).toBe("Last option");
});

test("filterSelectMenuOptions ranks label matches ahead of path matches and folds diacritics", () => {
  expect(parseSelectMenuSearchTerms('  "Tax Returns"  café  ')).toEqual([
    "tax returns",
    "cafe",
  ]);

  const options = [
    { id: "path-match", label: "Receipts", secondaryLabel: "Home / Taxes" },
    { id: "mid-match", label: "Syntax Notes", secondaryLabel: "Home / Dev" },
    {
      id: "word-prefix",
      label: "Quarterly Taxes",
      secondaryLabel: "Home / Finance",
    },
    { id: "starts-with", label: "Tax Returns 2026", secondaryLabel: "Home" },
    { id: "exact", label: "Tax", secondaryLabel: "Home" },
    { id: "cafe", label: "Café Menu", secondaryLabel: "Home / Travel" },
  ];

  const taxMatches = filterSelectMenuOptions(options, "tax");
  expect(taxMatches.options.map((option) => option.id)).toEqual([
    "exact",
    "starts-with",
    "word-prefix",
    "mid-match",
    "path-match",
  ]);

  const multiTerm = filterSelectMenuOptions(options, "home receipts");
  expect(multiTerm.options.map((option) => option.id)).toEqual(["path-match"]);

  const quotedPrefix = filterSelectMenuOptions(
    [
      { id: "secondary", label: "Archive", secondaryLabel: "Tax Returns" },
      { id: "prefix", label: "Tax Returns 2026", secondaryLabel: "Home" },
      { id: "exact", label: "Tax Returns", secondaryLabel: "Home" },
    ],
    '"tax returns"',
  );
  expect(quotedPrefix.options.map((option) => option.id)).toEqual([
    "exact",
    "prefix",
    "secondary",
  ]);

  const diacritic = filterSelectMenuOptions(options, "cafe");
  expect(diacritic.options.map((option) => option.id)).toEqual(["cafe"]);
  expect(highlightSelectMenuText("Café Menu", diacritic.terms)).toEqual([
    { highlighted: true, text: "Café" },
    { highlighted: false, text: " Menu" },
  ]);
});

test("a searchable portaled combobox filters dynamically, highlights matches, and supports keyboard selection", async () => {
  const changes: string[] = [];
  const view = render(
    <MiniAppSelectMenu
      ariaLabel="Folder to search"
      emptySearchLabel="No matching folders"
      onChange={(value) => changes.push(value)}
      options={[
        { id: "home", label: "Home" },
        { id: "work", label: "Work", secondaryLabel: "Home" },
        {
          id: "taxes",
          label: "Tax Returns 2026",
          secondaryLabel: "Home / Finance",
        },
        {
          id: "receipts",
          label: "Receipts",
          secondaryLabel: "Home / Finance / Taxes",
        },
      ]}
      portaled
      searchable
      searchPlaceholder="Search folders…"
      value="home"
    />,
  );

  const trigger = view.getByRole("combobox", { name: "Folder to search" });
  trigger.focus();

  // Typing a printable key on the closed trigger opens and pre-fills the filter.
  fireEvent.keyDown(trigger, { key: "f" });
  const searchInput = view.getByRole("textbox", {
    name: "Search folders…",
  }) as HTMLInputElement;
  await waitFor(() => {
    expect(document.activeElement).toBe(searchInput);
  });
  expect(searchInput.value).toBe("f");
  expect(searchInput.selectionStart).toBe(1);
  expect(searchInput.selectionEnd).toBe(1);

  fireEvent.change(searchInput, { target: { value: "finance" } });
  const optionIds = view
    .getAllByRole("option")
    .map((option) => option.getAttribute("data-value"));
  expect(optionIds).toEqual(["taxes", "receipts"]);
  expect(
    Array.from(
      document.body.querySelectorAll(".mini-app-select-menu-option mark"),
    ).map((element) => element.textContent),
  ).toEqual(["Finance", "Finance"]);

  // ArrowDown moves to the second filtered match and Enter selects it.
  fireEvent.keyDown(searchInput, { key: "ArrowDown" });
  fireEvent.keyDown(searchInput, { key: "Enter" });
  expect(changes).toEqual(["receipts"]);
  expect(view.queryByRole("listbox")).toBeNull();
  expect(document.activeElement).toBe(trigger);

  // Reopening clears the previous filter; typing a non-matching term shows empty state.
  fireEvent.click(trigger);
  const reopenedInput = view.getByRole("textbox", {
    name: "Search folders…",
  }) as HTMLInputElement;
  expect(reopenedInput.value).toBe("");
  fireEvent.change(reopenedInput, { target: { value: "zzzz" } });
  const emptyStatus = view.getByRole("status");
  expect(emptyStatus.textContent).toBe("No matching folders");
  expect(view.getByRole("listbox").contains(emptyStatus)).toBe(false);

  // Clear button resets the query without closing the menu.
  fireEvent.click(view.getByRole("button", { name: "Clear filter" }));
  expect(reopenedInput.value).toBe("");
  expect(view.getAllByRole("option")).toHaveLength(4);

  // Escape closes and restores focus to trigger.
  fireEvent.keyDown(reopenedInput, { key: "Escape" });
  expect(view.queryByRole("listbox")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

test("transitionMiniAppSelectMenuState keeps closed states closed and resets query on close", () => {
  expect(
    transitionMiniAppSelectMenuState(INITIAL_SELECT_MENU_STATE, {
      type: "close",
    }),
  ).toBe(INITIAL_SELECT_MENU_STATE);
  expect(
    transitionMiniAppSelectMenuState(INITIAL_SELECT_MENU_STATE, {
      highlightedId: "a",
      type: "highlight",
    }),
  ).toBe(INITIAL_SELECT_MENU_STATE);
  expect(
    transitionMiniAppSelectMenuState(INITIAL_SELECT_MENU_STATE, {
      highlightedId: null,
      searchQuery: "late",
      type: "set-search-query",
    }),
  ).toBe(INITIAL_SELECT_MENU_STATE);

  const opened = transitionMiniAppSelectMenuState(INITIAL_SELECT_MENU_STATE, {
    highlightedId: null,
    searchQuery: "w",
    type: "open",
  });
  expect(opened).toEqual({
    highlightedId: null,
    searchQuery: "w",
    status: "open",
  });

  const highlighted = transitionMiniAppSelectMenuState(opened, {
    highlightedId: "work",
    type: "highlight",
  });
  expect(highlighted).toEqual({
    highlightedId: "work",
    searchQuery: "w",
    status: "open",
  });
  expect(
    transitionMiniAppSelectMenuState(highlighted, {
      highlightedId: "work",
      type: "highlight",
    }),
  ).toBe(highlighted);

  expect(transitionMiniAppSelectMenuState(highlighted, { type: "close" })).toBe(
    INITIAL_SELECT_MENU_STATE,
  );
});

test("searchable menu defers input focus until a hidden portal menu becomes visible", async () => {
  const originalGetComputedStyle = window.getComputedStyle;
  let hidden = true;
  window.getComputedStyle = ((element: Element, pseudo?: string | null) => {
    const computed = originalGetComputedStyle.call(window, element, pseudo);
    if (hidden && element instanceof HTMLInputElement) {
      return new Proxy(computed, {
        get(target, prop, receiver) {
          if (prop === "visibility") {
            return "hidden";
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }
    return computed;
  }) as typeof window.getComputedStyle;

  try {
    const view = render(
      <MiniAppSelectMenu
        ariaLabel="Folder to search"
        onChange={() => undefined}
        options={[{ id: "home", label: "Home" }]}
        portaled
        searchable
        searchPlaceholder="Search folders…"
        value="home"
      />,
    );

    const trigger = view.getByRole("combobox", { name: "Folder to search" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "h" });

    const searchInput = document.body.querySelector<HTMLInputElement>(
      ".mini-app-select-menu-search-input",
    );
    if (!searchInput) {
      throw new Error("Expected search input inside portaled menu.");
    }
    // While visibility is hidden, focus does not run against the hidden input.
    expect(document.activeElement).not.toBe(searchInput);

    // Once Menu clears visibility: hidden on its style attribute, observer focuses input.
    hidden = false;
    const menuEl = searchInput.closest<HTMLElement>(".menu");
    if (!menuEl) {
      throw new Error("Expected portaled .menu host.");
    }
    menuEl.style.visibility = "visible";

    await waitFor(() => {
      expect(document.activeElement).toBe(searchInput);
    });
    expect(searchInput.selectionStart).toBe(1);
    expect(searchInput.selectionEnd).toBe(1);
  } finally {
    window.getComputedStyle = originalGetComputedStyle;
  }
});
