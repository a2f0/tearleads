import { expect, test } from "bun:test";
import {
  DEFAULT_CONTAINER_ICON_SLUG,
  getExplorerContainerIcon,
  toSelectableContainerIconSlug,
  toStoredContainerIcon,
} from "./explorerContainerIcons";

test("bundled icons and legacy album alias resolve to their own glyphs", () => {
  expect(
    getExplorerContainerIcon({ icon: "playlist", isOpen: false }).name,
  ).toBe("playlist");
  expect(getExplorerContainerIcon({ icon: "album", isOpen: false }).name).toBe(
    "album",
  );
  expect(
    getExplorerContainerIcon({ icon: "rocket-launch", isOpen: true }).name,
  ).toBe("rocket-launch");
});

test("unset and unknown icons fall back to the folder glyph", () => {
  expect(getExplorerContainerIcon({ icon: null, isOpen: false }).name).toBe(
    "folder",
  );
  expect(getExplorerContainerIcon({ icon: null, isOpen: true }).name).toBe(
    "folder-open",
  );
  expect(
    getExplorerContainerIcon({ icon: "mystery", isOpen: false }).name,
  ).toBe("folder");
});

test("Object.prototype property names fall back safely to the folder glyph", () => {
  const defaultFolder = getExplorerContainerIcon({ icon: null, isOpen: false });
  for (const dangerousName of [
    "constructor",
    "__proto__",
    "toString",
    "valueOf",
    "hasOwnProperty",
  ]) {
    const resolved = getExplorerContainerIcon({
      icon: dangerousName,
      isOpen: false,
    });
    expect(resolved.name).toBe("folder");
    expect(resolved.Component).toBe(defaultFolder.Component);
  }
});

test("the trash slug is preserved for the app-managed trash folder", () => {
  expect(getExplorerContainerIcon({ icon: "trash", isOpen: true }).name).toBe(
    "trash",
  );
});

test("the contacts slug resolves to the address-book glyph regardless of open state", () => {
  expect(
    getExplorerContainerIcon({ icon: "contacts", isOpen: false }).name,
  ).toBe("contacts");
  expect(
    getExplorerContainerIcon({ icon: "contacts", isOpen: true }).name,
  ).toBe("contacts");
});

test("stored icon values map to canonical bundled picker slugs, defaulting to folder", () => {
  expect(toSelectableContainerIconSlug(null)).toBe(DEFAULT_CONTAINER_ICON_SLUG);
  expect(toSelectableContainerIconSlug(undefined)).toBe(
    DEFAULT_CONTAINER_ICON_SLUG,
  );
  expect(toSelectableContainerIconSlug("")).toBe(DEFAULT_CONTAINER_ICON_SLUG);
  expect(toSelectableContainerIconSlug("  playlist  ")).toBe("playlist");
  expect(toSelectableContainerIconSlug("rocket-launch")).toBe("rocket-launch");
  expect(toSelectableContainerIconSlug("album")).toBe("images");
  expect(toSelectableContainerIconSlug("contacts")).toBe("address-book");
  expect(toSelectableContainerIconSlug("trash")).toBe("trash");
  expect(toSelectableContainerIconSlug("unknown-icon")).toBe(
    DEFAULT_CONTAINER_ICON_SLUG,
  );
});

test("the default folder slug persists as null while other bundled slugs persist verbatim", () => {
  expect(toStoredContainerIcon("folder")).toBeNull();
  expect(toStoredContainerIcon("not-a-bundled-icon")).toBeNull();
  expect(toStoredContainerIcon("playlist")).toBe("playlist");
  expect(toStoredContainerIcon("rocket-launch")).toBe("rocket-launch");
  expect(toStoredContainerIcon("images")).toBe("images");
});

test("picked bundled slugs round-trip cleanly", () => {
  for (const slug of [
    "folder",
    "playlist",
    "images",
    "rocket-launch",
    "star",
  ]) {
    expect(toSelectableContainerIconSlug(toStoredContainerIcon(slug))).toBe(
      slug,
    );
  }
});
