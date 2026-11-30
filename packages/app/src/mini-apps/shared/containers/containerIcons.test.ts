import { afterEach, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import type { IconGlyph } from "../../../components/icons/iconGlyph";
import { getStoredIconComponent } from "../../../components/icons/storedIcon";
import {
  FolderIcon,
  FolderOpenIcon,
} from "../../../components/icons/themedIcons";
import { getContainerIcon } from "./containerIcons";

afterEach(cleanup);

function drawnMarkup(Component: IconGlyph): string {
  const view = render(createElement(Component, { size: 16 }));
  const markup = view.container.innerHTML;
  view.unmount();
  return markup;
}

test("an unset or malformed icon draws the theme's folder, open or closed", () => {
  for (const icon of [null, undefined, "", "   ", "folder", "trash", "a:b:c"]) {
    const closed = getContainerIcon({ icon, isOpen: false });
    expect(closed).toEqual({
      Component: FolderIcon,
      containerIcon: null,
      name: "folder",
    });
    const open = getContainerIcon({ icon, isOpen: true });
    expect(open.Component).toBe(FolderOpenIcon);
    expect(open.name).toBe("folder-open");
  }
});

test("a stored id draws that icon, open or closed, falling back to the folder", () => {
  for (const isOpen of [false, true]) {
    const resolved = getContainerIcon({
      icon: " Phosphor:Rocket-Launch ",
      isOpen,
    });
    expect(resolved.containerIcon).toBe("phosphor:rocket-launch");
    expect(resolved.name).toBe("phosphor:rocket-launch");
    expect(resolved.Component).toBe(
      getStoredIconComponent(
        "phosphor:rocket-launch",
        isOpen ? FolderOpenIcon : FolderIcon,
      ) ?? FolderIcon,
    );
  }
});

test("an id no installed pack draws falls back to the folder for its state", () => {
  for (const [isOpen, Folder] of [
    [false, FolderIcon],
    [true, FolderOpenIcon],
  ] as const) {
    const resolved = getContainerIcon({ icon: "nopack:star", isOpen });
    expect(resolved.containerIcon).toBe("nopack:star");
    expect(drawnMarkup(resolved.Component)).toBe(drawnMarkup(Folder));
  }
});

test("system folders store theme ids, which keep their stored value", () => {
  const trash = getContainerIcon({ icon: "theme:trash", isOpen: true });
  expect(trash.containerIcon).toBe("theme:trash");
  expect(trash.name).toBe("theme:trash");
});
