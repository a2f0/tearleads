import { afterEach, describe, expect, test } from "bun:test";
import { RocketLaunchIcon } from "@phosphor-icons/react/dist/csr/RocketLaunch";
import { cleanup, render } from "@testing-library/react";
import type { ReactElement } from "react";
import { filterIconCatalog, loadIconCatalog } from "../../iconCatalog";
import { ICON_NAMES } from "../../iconNames";
import { PHOSPHOR_ICON_PACK } from "./phosphorPack";

afterEach(cleanup);

function renderedPath(element: ReactElement): string | null | undefined {
  const view = render(element);
  const path = view.container.querySelector("svg path")?.getAttribute("d");
  view.unmount();
  return path;
}

describe("Phosphor icon pack", () => {
  test("names every theme glyph after the Phosphor icon it draws", () => {
    // `theme-invert` is the color theme's own mark, drawn by windowing.
    const phosphorNames = ICON_NAMES.filter((name) => name !== "theme-invert");
    expect(
      phosphorNames.filter((name) => !PHOSPHOR_ICON_PACK.catalog.has(name)),
    ).toEqual([]);
  });

  test("validates catalog names synchronously and loads the full catalog lazily", async () => {
    expect(PHOSPHOR_ICON_PACK.catalog.has("rocket-launch")).toBe(true);
    expect(PHOSPHOR_ICON_PACK.catalog.has("not-a-real-icon")).toBe(false);

    const catalog = await loadIconCatalog(PHOSPHOR_ICON_PACK);
    expect(catalog.icons.length).toBeGreaterThan(1400);
    expect(catalog.byName.get("folder")?.label).toBe("Folder");
    expect(catalog.byName.get("rocket-launch")?.label).toBe("Rocket Launch");
    expect(await loadIconCatalog(PHOSPHOR_ICON_PACK)).toBe(catalog);
  });

  test("filters the catalog by case-insensitive multi-token search", async () => {
    const { icons } = await loadIconCatalog(PHOSPHOR_ICON_PACK);
    const matches = filterIconCatalog(icons, "Rocket LAUNCH");
    expect(matches.some((icon) => icon.name === "rocket-launch")).toBe(true);
    expect(filterIconCatalog(icons, "   ")).toBe(icons);
    expect(filterIconCatalog(icons, "zzzz-no-such-icon")).toEqual([]);
  });

  test("draws catalog icons with Phosphor's own regular and light geometry", async () => {
    const { byName } = await loadIconCatalog(PHOSPHOR_ICON_PACK);
    const entry = byName.get("rocket-launch");
    if (!entry) {
      throw new Error("Expected a rocket-launch catalog entry.");
    }
    const { Glyph } = entry;

    const phosphorRegular = renderedPath(
      <RocketLaunchIcon size={20} weight="regular" />,
    );
    const phosphorLight = renderedPath(
      <RocketLaunchIcon size={20} weight="light" />,
    );
    expect(phosphorRegular).toBeTruthy();
    expect(phosphorRegular).not.toBe(phosphorLight);
    expect(renderedPath(<Glyph size={20} weight="regular" />)).toBe(
      phosphorRegular,
    );
    expect(renderedPath(<Glyph size={20} weight="light" />)).toBe(
      phosphorLight,
    );

    const titled = render(<Glyph alt="Rocket Launch" size={32} />);
    expect(titled.container.querySelector("svg title")?.textContent).toBe(
      "Rocket Launch",
    );
    expect(
      titled.container.querySelector("svg")?.getAttribute("aria-hidden"),
    ).toBeNull();
  });
});
