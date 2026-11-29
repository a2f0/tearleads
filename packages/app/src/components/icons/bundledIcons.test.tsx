import { describe, expect, test } from "bun:test";
import { render } from "@testing-library/react";
import {
  BUNDLED_ICON_BY_SLUG,
  BUNDLED_ICONS,
  BundledIconGlyph,
  filterBundledIcons,
  getBundledIconComponent,
  getBundledIconDescriptor,
  normalizeBundledIconSlug,
} from "./bundledIcons";

describe("bundledIcons", () => {
  test("bundles the full Phosphor catalog with regular and light paths", () => {
    expect(BUNDLED_ICONS.length).toBeGreaterThanOrEqual(1500);
    expect(BUNDLED_ICON_BY_SLUG.size).toBe(BUNDLED_ICONS.length);

    for (const slug of [
      "folder",
      "folder-open",
      "images",
      "address-book",
      "trash",
      "file",
      "note",
      "rocket-launch",
      "star",
      "washing-machine",
    ]) {
      const descriptor = getBundledIconDescriptor(slug);
      expect(descriptor).not.toBeNull();
      expect(descriptor?.regularPath.length).toBeGreaterThan(0);
      expect(descriptor?.lightPath.length).toBeGreaterThan(0);
    }
  });

  test("normalizes valid slugs and rejects unknown or empty inputs", () => {
    expect(normalizeBundledIconSlug("  Rocket-Launch ")).toBe("rocket-launch");
    expect(normalizeBundledIconSlug("not-a-real-icon")).toBeNull();
    expect(normalizeBundledIconSlug("")).toBeNull();
    expect(normalizeBundledIconSlug(null)).toBeNull();
    expect(normalizeBundledIconSlug(undefined)).toBeNull();
  });

  test("caches icon component identity per slug and renders regular vs light paths", () => {
    const first = getBundledIconComponent("rocket-launch");
    const second = getBundledIconComponent("ROCKET-LAUNCH");
    expect(first).not.toBeNull();
    expect(first).toBe(second);
    expect(getBundledIconComponent("unknown-icon")).toBeNull();

    const descriptor = getBundledIconDescriptor("rocket-launch");
    if (!descriptor || !first) {
      throw new Error("Expected rocket-launch icon descriptor");
    }
    const RocketIcon = first;

    const regularRender = render(<RocketIcon size={20} weight="regular" />);
    expect(
      regularRender.container.querySelector("path")?.getAttribute("d"),
    ).toBe(descriptor.regularPath);
    regularRender.unmount();

    const lightRender = render(
      <BundledIconGlyph
        alt="Rocket"
        icon={descriptor}
        size={32}
        weight="light"
      />,
    );
    expect(lightRender.container.querySelector("path")?.getAttribute("d")).toBe(
      descriptor.lightPath,
    );
    expect(lightRender.container.querySelector("title")?.textContent).toBe(
      "Rocket",
    );
    lightRender.unmount();
  });

  test("filters icons by multi-token case-insensitive queries", () => {
    expect(filterBundledIcons("   ")).toBe(BUNDLED_ICONS);

    const rocketResults = filterBundledIcons("launch rocket");
    expect(rocketResults.some((icon) => icon.slug === "rocket-launch")).toBe(
      true,
    );
    expect(filterBundledIcons("definitely-not-an-icon-name")).toHaveLength(0);
  });
});
