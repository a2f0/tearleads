import { describe, expect, test } from "bun:test";
import { BUNDLED_ICON_BY_SLUG } from "../../../components/icons/bundledIcons";
import { DOCUMENT_TYPE_DEFINITIONS } from "../../../document-types/registry";
import {
  DEFAULT_FALLBACK_DOCUMENT_ICON_SLUG,
  getDocumentTypeDefaultIconSlug,
  resolveDocumentIcon,
  toSelectableDocumentIconSlug,
  toStoredDocumentIcon,
} from "./documentIcons";

describe("documentIcons", () => {
  test("every registered document kind maps to a bundled default icon slug and omits storing it", () => {
    for (const definition of DOCUMENT_TYPE_DEFINITIONS) {
      const defaultSlug = getDocumentTypeDefaultIconSlug(definition.kind);
      expect(BUNDLED_ICON_BY_SLUG.has(defaultSlug)).toBe(true);
      expect(toStoredDocumentIcon(definition.kind, defaultSlug)).toBeNull();
      expect(toSelectableDocumentIconSlug(definition.kind, null)).toBe(
        defaultSlug,
      );
      expect(
        resolveDocumentIcon({
          documentKind: definition.kind,
          icon: defaultSlug,
        }).customIcon,
      ).toBeNull();
    }
  });

  test("unknown document kinds fall back to the generic file slug", () => {
    expect(getDocumentTypeDefaultIconSlug("unknown_future_kind")).toBe(
      DEFAULT_FALLBACK_DOCUMENT_ICON_SLUG,
    );
    expect(
      toStoredDocumentIcon(
        "unknown_future_kind",
        DEFAULT_FALLBACK_DOCUMENT_ICON_SLUG,
      ),
    ).toBeNull();
    expect(toStoredDocumentIcon("unknown_future_kind", "rocket-launch")).toBe(
      "rocket-launch",
    );
  });

  test("custom bundled icons resolve and round-trip while rejecting unknown slugs", () => {
    expect(toStoredDocumentIcon("note", "  Rocket-Launch ")).toBe(
      "rocket-launch",
    );
    expect(toStoredDocumentIcon("note", "not-an-icon")).toBeNull();
    expect(toSelectableDocumentIconSlug("note", "rocket-launch")).toBe(
      "rocket-launch",
    );
    expect(toSelectableDocumentIconSlug("note", "not-an-icon")).toBe("note");

    const custom = resolveDocumentIcon({
      documentKind: "note",
      icon: "rocket-launch",
    });
    expect(custom.customIcon).toBe("rocket-launch");
    expect(custom.name).toBe("rocket-launch");

    const fallback = resolveDocumentIcon({
      documentKind: "note",
      icon: "not-an-icon",
    });
    expect(fallback.customIcon).toBeNull();
    expect(fallback.name).toBe("note");
  });
});
