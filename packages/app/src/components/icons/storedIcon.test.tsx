import { afterEach, describe, expect, test } from "bun:test";
import {
  CONTACTS_CONTAINER_ICON,
  EXPLORER_TRASH_CONTAINER_ICON,
} from "@tearleads/app-domain/stores/systemContainers";
import { cleanup, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import type { IconGlyph } from "./iconGlyph";
import type { IconPack } from "./iconPack";
import { createTestIconPack } from "./iconPack.testFixtures";
import { IconPackContext } from "./iconPackContext";
import { PHOSPHOR_ICON_PACK } from "./packs/phosphor/phosphorPack";
import {
  getStoredIconComponent,
  type ThemeIconId,
  themeIconId,
} from "./storedIcon";
import { FolderIcon, TrashIcon } from "./themedIcons";

afterEach(cleanup);

const TEST_PACK = createTestIconPack();
const PACKS = [PHOSPHOR_ICON_PACK, TEST_PACK];

function withActivePack(activePack: IconPack, children: ReactNode) {
  return (
    <IconPackContext.Provider
      value={{ activePack, packs: PACKS, setActivePack: () => undefined }}
    >
      {children}
    </IconPackContext.Provider>
  );
}

function drawn(view: ReturnType<typeof render>) {
  const svg = view.container.querySelector("svg");
  return {
    glyph: svg?.getAttribute("data-glyph") ?? null,
    pack: svg?.getAttribute("data-pack") ?? null,
  };
}

function resolve(value: string | null, Fallback: IconGlyph = FolderIcon) {
  const Glyph = getStoredIconComponent(value, Fallback);
  if (!Glyph) {
    throw new Error(`Expected ${value} to resolve.`);
  }
  return Glyph;
}

describe("themed icons", () => {
  test("draw with whichever pack is active", () => {
    expect(TrashIcon.iconName).toBe("trash");

    const phosphor = render(withActivePack(PHOSPHOR_ICON_PACK, <TrashIcon />));
    expect(drawn(phosphor).pack).toBeNull();
    expect(phosphor.container.querySelector("svg path")).not.toBeNull();
    phosphor.unmount();

    const testView = render(withActivePack(TEST_PACK, <TrashIcon size={12} />));
    expect(drawn(testView)).toEqual({ glyph: "trash", pack: "test" });
    expect(testView.container.querySelector("svg")?.getAttribute("width")).toBe(
      "12",
    );
  });
});

describe("stored icon ids", () => {
  test("only namespaced ids resolve, and each resolves to one cached component", () => {
    expect(getStoredIconComponent(null, FolderIcon)).toBeNull();
    expect(getStoredIconComponent("folder", FolderIcon)).toBeNull();
    expect(getStoredIconComponent("phosphor:", FolderIcon)).toBeNull();
    expect(resolve(" Phosphor:Rocket-Launch ")).toBe(
      resolve("phosphor:rocket-launch"),
    );
    expect(resolve("phosphor:rocket-launch", TrashIcon)).not.toBe(
      resolve("phosphor:rocket-launch"),
    );
    expect(themeIconId("trash")).toBe("theme:trash");
  });

  test("theme ids follow the active pack", () => {
    const Trash = resolve("theme:trash");
    const view = render(withActivePack(TEST_PACK, <Trash />));
    expect(drawn(view)).toEqual({ glyph: "trash", pack: "test" });
  });

  test("system-container icon constants stay valid theme icon ids", () => {
    const iconIds: ReadonlyArray<ThemeIconId> = [
      CONTACTS_CONTAINER_ICON,
      EXPLORER_TRASH_CONTAINER_ICON,
    ];
    for (const iconId of iconIds) {
      const Glyph = resolve(iconId, FolderIcon);
      const view = render(withActivePack(TEST_PACK, <Glyph />));
      expect(drawn(view)).toEqual({
        glyph: iconId.slice("theme:".length),
        pack: "test",
      });
      view.unmount();
    }
  });

  test("pack ids draw from their own pack whichever pack is active", async () => {
    const Spark = resolve("test:spark");
    const view = render(withActivePack(PHOSPHOR_ICON_PACK, <Spark />));
    await waitFor(() =>
      expect(drawn(view)).toEqual({ glyph: "catalog:spark", pack: "test" }),
    );
  });

  test("ids nothing installed can draw fall back", () => {
    for (const value of [
      "theme:not-a-glyph",
      "lucide:sparkles",
      "test:not-in-catalog",
    ]) {
      const Glyph = resolve(value, TrashIcon);
      const view = render(withActivePack(TEST_PACK, <Glyph />));
      expect(drawn(view)).toEqual({ glyph: "trash", pack: "test" });
      view.unmount();
    }
  });
});
