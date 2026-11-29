import { describe, expect, test } from "bun:test";
import { FileIcon } from "@phosphor-icons/react/dist/csr/File";
import { normalizeBundledIconSlug } from "../../../components/icons/bundledIcons";
import { DOCUMENT_TYPE_DEFINITIONS } from "../../../document-types/registry";
import {
  DEFAULT_FALLBACK_DOCUMENT_ICON_SLUG,
  getDocumentTypeDefaultIconSlug,
  resolveDocumentIcon,
  toSelectableDocumentIconSlug,
  toStoredDocumentIcon,
} from "./documentIcons";

describe("documentIcons", () => {
  test("maps every registered document kind to its real Phosphor icon slug and never stores defaults", () => {
    for (const definition of DOCUMENT_TYPE_DEFINITIONS) {
      const defaultSlug = getDocumentTypeDefaultIconSlug(definition.kind);
      expect(normalizeBundledIconSlug(defaultSlug)).toBe(defaultSlug);
      if (definition.createIcon !== FileIcon) {
        expect(defaultSlug).not.toBe(DEFAULT_FALLBACK_DOCUMENT_ICON_SLUG);
      }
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

    expect(getDocumentTypeDefaultIconSlug("note")).toBe("note");
    expect(getDocumentTypeDefaultIconSlug("contact")).toBe("address-book");
    expect(getDocumentTypeDefaultIconSlug("passport")).toBe("book-open-user");
    expect(getDocumentTypeDefaultIconSlug("tool")).toBe("wrench");
  });

  test("falls back to the generic file slug for unknown document kinds", () => {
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

  test("normalizes custom bundled icon overrides and ignores invalid slugs", () => {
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
