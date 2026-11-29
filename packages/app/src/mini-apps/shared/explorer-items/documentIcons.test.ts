import { describe, expect, test } from "bun:test";
import { isIconName } from "../../../components/icons/iconNames";
import { getStoredIconComponent } from "../../../components/icons/storedIcon";
import { FileIcon } from "../../../components/icons/themedIcons";
import {
  DOCUMENT_TYPE_DEFINITIONS,
  getDocumentTypeIcon,
} from "../../../document-types/registry";
import { resolveDocumentIcon } from "./documentIcons";

describe("documentIcons", () => {
  test("every document kind's default is a themed glyph from the vocabulary", () => {
    for (const definition of DOCUMENT_TYPE_DEFINITIONS) {
      expect(isIconName(definition.createIcon.iconName)).toBe(true);
      expect(
        resolveDocumentIcon({ documentKind: definition.kind, icon: null }),
      ).toEqual({
        Component: definition.createIcon,
        customIcon: null,
        name: definition.kind,
      });
    }
    expect(getDocumentTypeIcon("note").iconName).toBe("note");
    expect(getDocumentTypeIcon("contact").iconName).toBe("address-book");
    expect(getDocumentTypeIcon("unknown_future_kind")).toBe(FileIcon);
  });

  test("a stored id draws that icon, falling back to the kind's glyph", () => {
    const custom = resolveDocumentIcon({
      documentKind: "note",
      icon: "  Phosphor:Rocket-Launch ",
    });
    expect(custom.customIcon).toBe("phosphor:rocket-launch");
    expect(custom.name).toBe("phosphor:rocket-launch");
    expect(custom.Component).toBe(
      getStoredIconComponent(
        "phosphor:rocket-launch",
        getDocumentTypeIcon("note"),
      ) ?? FileIcon,
    );
  });

  test("a bare slug or malformed value reads as unset", () => {
    for (const icon of ["rocket-launch", "not an icon", ""]) {
      const fallback = resolveDocumentIcon({ documentKind: "note", icon });
      expect(fallback.customIcon).toBeNull();
      expect(fallback.name).toBe("note");
    }
  });
});
