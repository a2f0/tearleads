import { describe, expect, test } from "bun:test";
import { parseEnsureTransparencyLogMode } from "./ensureTransparencyLogMode";

describe("parseEnsureTransparencyLogMode", () => {
  test("maps empty argv and each supported flag to its closed mode", () => {
    expect(parseEnsureTransparencyLogMode([])).toBe("provision");
    expect(parseEnsureTransparencyLogMode(["--check-disabled"])).toBe(
      "check-disabled",
    );
    expect(parseEnsureTransparencyLogMode(["--check-freeze-ready"])).toBe(
      "check-freeze-ready",
    );
    expect(parseEnsureTransparencyLogMode(["--freeze-active"])).toBe(
      "freeze-active",
    );
  });

  test("rejects unknown, misspelled, duplicate, or combined flags", () => {
    for (const bad of [
      ["--freze-active"],
      ["--unknown"],
      ["provision"],
      ["--check-disabled", "--freeze-active"],
      ["--freeze-active", "--freeze-active"],
    ]) {
      expect(() => parseEnsureTransparencyLogMode(bad)).toThrow();
    }
  });
});
