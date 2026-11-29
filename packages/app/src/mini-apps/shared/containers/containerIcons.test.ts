import { expect, test } from "bun:test";
import { getStoredIconComponent } from "../../../components/icons/storedIcon";
import {
  FolderIcon,
  FolderOpenIcon,
} from "../../../components/icons/themedIcons";
import { getContainerIcon } from "./containerIcons";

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
      getStoredIconComponent("phosphor:rocket-launch", FolderIcon) ??
        FolderIcon,
    );
  }
});

test("system folders store theme ids, which keep their stored value", () => {
  const trash = getContainerIcon({ icon: "theme:trash", isOpen: true });
  expect(trash.containerIcon).toBe("theme:trash");
  expect(trash.name).toBe("theme:trash");
});
