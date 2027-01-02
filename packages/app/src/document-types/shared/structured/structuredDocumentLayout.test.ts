import { describe, expect, test } from "bun:test";
import {
  getStructuredFieldSpan,
  groupStructuredItems,
  type StructuredDocumentLayout,
} from "./structuredDocumentLayout";

interface SampleItem {
  readonly key: "a" | "b" | "c" | "d";
  readonly label: string;
}

const ITEMS: ReadonlyArray<SampleItem> = [
  { key: "a", label: "Alpha" },
  { key: "b", label: "Beta" },
  { key: "c", label: "Gamma" },
  { key: "d", label: "Delta" },
];

describe("structuredDocumentLayout", () => {
  test("returns null when no sections are configured", () => {
    expect(groupStructuredItems(ITEMS, (item) => item.key, undefined)).toBe(
      null,
    );
    expect(groupStructuredItems(ITEMS, (item) => item.key, [])).toBe(null);
  });

  test("groups items by section and omits empty sections", () => {
    const visible = ITEMS.filter((item) => item.key !== "c");
    const sections = groupStructuredItems(visible, (item) => item.key, [
      { fields: ["a", "b"], title: "Primary" },
      { fields: ["c"], title: "Variant Only" },
      { fields: ["d"], title: "Secondary" },
    ]);

    expect(sections).toEqual([
      {
        items: [
          { key: "a", label: "Alpha" },
          { key: "b", label: "Beta" },
        ],
        title: "Primary",
      },
      {
        items: [{ key: "d", label: "Delta" }],
        title: "Secondary",
      },
    ]);
  });

  test("preserves items omitted from sections in a fallback section", () => {
    const sections = groupStructuredItems(ITEMS, (item) => item.key, [
      { fields: ["a", "b"], title: "Primary" },
    ]);

    expect(sections).toEqual([
      {
        items: [
          { key: "a", label: "Alpha" },
          { key: "b", label: "Beta" },
        ],
        title: "Primary",
      },
      {
        items: [
          { key: "c", label: "Gamma" },
          { key: "d", label: "Delta" },
        ],
        title: "Additional Details",
      },
    ]);
  });

  test("deduplicates keys listed in multiple sections", () => {
    const sections = groupStructuredItems(ITEMS, (item) => item.key, [
      { fields: ["a", "b"], title: "First" },
      { fields: ["b", "c", "d"], title: "Second" },
    ]);

    expect(sections).toEqual([
      {
        items: [
          { key: "a", label: "Alpha" },
          { key: "b", label: "Beta" },
        ],
        title: "First",
      },
      {
        items: [
          { key: "c", label: "Gamma" },
          { key: "d", label: "Delta" },
        ],
        title: "Second",
      },
    ]);
  });

  test("resolves optional field spans", () => {
    const layout: StructuredDocumentLayout<SampleItem["key"]> = {
      spans: { b: "wide", d: "full" },
    };
    expect(getStructuredFieldSpan(layout, "a")).toBeUndefined();
    expect(getStructuredFieldSpan(layout, "b")).toBe("wide");
    expect(getStructuredFieldSpan(layout, "d")).toBe("full");
    expect(getStructuredFieldSpan(undefined, "b")).toBeUndefined();
  });
});
