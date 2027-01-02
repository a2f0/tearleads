import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { ComponentProps } from "react";
import { PlusIcon } from "../../icons/themedIcons";
import { MiniAppSelectMenu } from "./MiniAppSelectMenu";

afterEach(cleanup);

function renderMenu(
  props: Partial<ComponentProps<typeof MiniAppSelectMenu>> = {},
) {
  const changes: string[] = [];
  const view = render(
    <MiniAppSelectMenu
      ariaLabel="Letter"
      onChange={(value) => {
        changes.push(value);
      }}
      options={["a", "b", "c"].map((id) => ({ id, label: id.toUpperCase() }))}
      value="a"
      {...props}
    />,
  );
  const trigger = view.getByRole("combobox", { name: "Letter" });
  return {
    changes,
    highlighted: () =>
      view
        .getAllByRole("option")
        .find(({ id }) => id === trigger.getAttribute("aria-activedescendant"))
        ?.textContent,
    isOpen: () => view.queryByRole("listbox") !== null,
    /** Presses a key, and says whether the menu kept it from the page. */
    press: (key: string, init = {}) =>
      !fireEvent.keyDown(trigger, { key, ...init }),
    view,
  };
}

test.each(["Enter", " ", "ArrowDown", "ArrowUp", "Home", "End"])(
  "%p opens a closed menu",
  (key) => {
    const menu = renderMenu();
    expect(menu.press(key)).toBe(true);
    expect(menu.isOpen()).toBe(true);
  },
);

test.each(["Escape", "Tab", "b"])("a closed menu leaves %p alone", (key) => {
  const menu = renderMenu();
  expect(menu.press(key)).toBe(false);
  expect(menu.isOpen()).toBe(false);
});

test.each(["Enter", " "])("%p picks what End and the arrows reached", (key) => {
  const menu = renderMenu();
  menu.press("Enter");
  menu.press("End");
  expect(menu.highlighted()).toBe("C");
  menu.press("ArrowUp");
  expect(menu.highlighted()).toBe("B");
  expect(menu.press(key)).toBe(true);
  expect(menu.changes).toEqual(["b"]);
  expect(menu.isOpen()).toBe(false);
});

test("Home and End do nothing in a menu with only a footer", () => {
  const menu = renderMenu({
    footerAction: { icon: PlusIcon, label: "New", onSelect: () => undefined },
    options: [],
  });
  expect(menu.press("Home")).toBe(false);
  expect(menu.press("End")).toBe(false);
  expect(menu.isOpen()).toBe(false);
});

test("a letter opens only a closed menu that can be searched", () => {
  const menu = renderMenu({ searchable: true });
  expect(menu.press("b", { metaKey: true })).toBe(false);
  expect(menu.isOpen()).toBe(false);
  expect(menu.press("b")).toBe(true);
  expect(menu.view.getAllByRole("option")).toHaveLength(1);
  expect(menu.press("c")).toBe(false);
  expect(menu.view.getAllByRole("option")).toHaveLength(1);
});
