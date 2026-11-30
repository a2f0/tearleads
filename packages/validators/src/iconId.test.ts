import { describe, expect, test } from "bun:test";
import { formatIconId, normalizeIconId, parseIconId } from "./iconId";

describe("icon ids", () => {
  test("accept a namespaced kebab-case id, trimmed and lowercased", () => {
    expect(normalizeIconId("phosphor:rocket-launch")).toBe(
      "phosphor:rocket-launch",
    );
    expect(normalizeIconId("  Theme:Trash ")).toBe("theme:trash");
    expect(parseIconId("phosphor:qr-code")).toEqual({
      name: "qr-code",
      namespace: "phosphor",
    });
  });

  test("reject bare slugs, extra segments, and malformed input", () => {
    for (const value of [
      "folder",
      ":folder",
      "phosphor:",
      "a:b:c",
      "phosphor:rocket_launch",
      "phosphor:-rocket",
      "phosphor:rocket--launch",
      "",
      null,
      42,
      `phosphor:${"a".repeat(96)}`,
    ]) {
      expect(normalizeIconId(value)).toBeNull();
      expect(parseIconId(value)).toBeNull();
    }
  });

  test("format round-trips through parse", () => {
    const id = formatIconId("phosphor", "folder-open");
    expect(id).toBe("phosphor:folder-open");
    expect(parseIconId(id)).toEqual({
      name: "folder-open",
      namespace: "phosphor",
    });
  });
});
