import { afterEach, describe, expect, test } from "bun:test";
import { RocketLaunchIcon } from "@phosphor-icons/react/dist/csr/RocketLaunch";
import { cleanup, render, waitFor } from "@testing-library/react";
import {
  BundledIconGlyph,
  filterBundledIcons,
  formatBundledIconLabel,
  getBundledIconComponent,
  getLoadedBundledIconDescriptor,
  loadBundledIconCatalog,
  normalizeBundledIconSlug,
} from "./bundledIcons";

afterEach(cleanup);

describe("bundledIcons", () => {
  test("validates slugs synchronously and loads the full Phosphor catalog lazily", async () => {
    expect(normalizeBundledIconSlug("  Folder  ")).toBe("folder");
    expect(normalizeBundledIconSlug("rocket-launch")).toBe("rocket-launch");
    expect(normalizeBundledIconSlug("not-a-real-icon")).toBeNull();
    expect(formatBundledIconLabel("rocket-launch")).toBe("Rocket Launch");

    const catalog = await loadBundledIconCatalog();
    expect(catalog.icons.length).toBeGreaterThan(1400);
    expect(getLoadedBundledIconDescriptor("folder")?.label).toBe("Folder");
    expect(getLoadedBundledIconDescriptor("rocket-launch")?.label).toBe(
      "Rocket Launch",
    );
    expect(getLoadedBundledIconDescriptor("not-a-real-icon")).toBeNull();
  });

  test("filters icons by case-insensitive multi-token search", async () => {
    const catalog = await loadBundledIconCatalog();
    const matches = filterBundledIcons(catalog.icons, "rocket launch");
    expect(matches.some((icon) => icon.slug === "rocket-launch")).toBe(true);
    expect(filterBundledIcons(catalog.icons, "   ").length).toBe(
      catalog.icons.length,
    );
    expect(filterBundledIcons(catalog.icons, "zzzz-no-such-icon")).toEqual([]);
  });

  test("renders both regular and light weights with SVG path data", async () => {
    const catalog = await loadBundledIconCatalog();
    const descriptor = catalog.bySlug.get("rocket-launch");
    if (!descriptor) {
      throw new Error("Expected rocket-launch descriptor.");
    }
    expect(descriptor.regularPath).not.toBe(descriptor.lightPath);

    const RocketIcon = getBundledIconComponent("rocket-launch");
    if (!RocketIcon) {
      throw new Error("Expected rocket-launch component.");
    }
    expect(getBundledIconComponent("rocket-launch")).toBe(RocketIcon);
    expect(getBundledIconComponent("missing-slug")).toBeNull();

    const realRegular = render(<RocketLaunchIcon size={20} weight="regular" />);
    const expectedRegularPath = realRegular.container
      .querySelector("svg path")
      ?.getAttribute("d");
    realRegular.unmount();

    const realLight = render(<RocketLaunchIcon size={32} weight="light" />);
    const expectedLightPath = realLight.container
      .querySelector("svg path")
      ?.getAttribute("d");
    realLight.unmount();

    expect(expectedRegularPath).toBeTruthy();
    expect(expectedLightPath).toBeTruthy();
    expect(expectedRegularPath).not.toBe(expectedLightPath);

    const regularRender = render(<RocketIcon size={20} weight="regular" />);
    await waitFor(() => {
      const regularPath = regularRender.container
        .querySelector("svg path")
        ?.getAttribute("d");
      expect(regularPath).toBe(expectedRegularPath);
    });
    regularRender.unmount();

    const lightRender = render(
      <BundledIconGlyph
        alt="Rocket Launch"
        icon={descriptor}
        size={32}
        weight="light"
      />,
    );
    const lightPath = lightRender.container
      .querySelector("svg path")
      ?.getAttribute("d");
    expect(lightPath).toBe(expectedLightPath);
    expect(lightRender.container.querySelector("svg title")?.textContent).toBe(
      "Rocket Launch",
    );
  });
});
